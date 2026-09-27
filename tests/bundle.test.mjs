// The installable package as CanvasTTY runs it: file integrity, the bundled service over JSON-RPC lines with the fake
// ACP agent, no agent left behind after shutdown, and — when CANVASTTY_REPO points at a CanvasTTY checkout — the
// manifest against CanvasTTY's own validator and a conversation through CanvasTTY's own service supervisor.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const root = new URL('../', import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, 'canvastty.plugin.json'), 'utf8'));
const FAKE = join(root, 'tests/fixtures/fake-acp-agent.mjs');
const base = realpathSync(mkdtempSync(join(tmpdir(), 'acp-bundle-')));
const home = join(base, 'home');
const project = join(home, 'project');
const bin = join(base, 'bin');
mkdirSync(project, { recursive: true }); mkdirSync(bin);
symlinkSync(FAKE, join(bin, 'gemini'));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const PATH = `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`;
const agentsAlive = () => { try { return execFileSync('/usr/bin/pgrep', ['-f', bin], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length; } catch { return 0; } };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, check, ms = 8_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (check(value)) return value;
    if (Date.now() > end) throw new Error(`timed out; last: ${JSON.stringify(value).slice(0, 1_500)}`);
    await wait(40);
  }
}

test('coreFiles match the package bytes; the service and page are single bundled files; the permissions are small', () => {
  for (const file of manifest.coreFiles) {
    const bytes = readFileSync(join(root, file.path));
    assert.equal(bytes.length, file.bytes, file.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, `${file.path}: run npm run build`);
  }
  for (const path of ['services/acp.mjs', 'app/acp.js']) assert.doesNotMatch(readFileSync(join(root, path), 'utf8'), /^import .* from ["']\.\.?\//mu, `${path} is bundled`);
  assert.equal(manifest.id, 'canvastty-acp');
  assert.deepEqual(manifest.permissions, ['storage', 'secrets']);
  assert.doesNotMatch(readFileSync(join(root, 'app/acp.js'), 'utf8'), /innerHTML|secrets\.get/u, 'the page renders text only and never reads a key back');
});

/** A conversation driven through `request`, with `events()` returning the session events seen so far. */
async function conversation(request, events) {
  const state = await request('state', {});
  assert.equal(state.agents.find(a => a.id === 'gemini').path, join(bin, 'gemini'));
  const { sessionId } = await request('start', { agentId: 'gemini', cwd: project, account: 'own' });
  const view = () => request('session', { sessionId });
  await until(view, v => v.phase === 'idle');
  await request('confirm', { sessionId, model: 'fake-small' });
  await request('prompt', { sessionId, text: 'hello' });
  const hello = await until(view, v => v.phase === 'done');
  assert.equal(hello.items.at(-1).text, 'Hello from the fake ACP agent.');
  assert.ok(events().some(e => e.items.some(i => i.type === 'agent')), 'streamed to the page as events');
  await request('prompt', { sessionId, text: 'sudo' });
  const sudo = await until(view, v => v.phase === 'done' && /Command answer/.test(v.items.at(-1).text ?? ''));
  assert.equal(sudo.items.findLast(i => i.type === 'permission').state, 'blocked');
  await request('prompt', { sessionId, text: 'write' });
  const ask = await until(view, v => v.items.find(i => i.type === 'permission' && i.state === 'pending'), v => !!v);
  await request('answer', { sessionId, token: ask.items.find(i => i.state === 'pending').token, choice: 'allow' });
  await until(view, v => v.phase === 'done' && /Wrote/.test(v.items.at(-1).text ?? ''));
  assert.equal(existsSync(join(project, 'notes.txt')), true);
  rmSync(join(project, 'notes.txt'));
  assert.equal(agentsAlive(), 1);
  return sessionId;
}

test('the bundled service over JSON-RPC lines: a conversation, then shutdown leaves no agent process', async t => {
  const child = spawn(process.execPath, [join(root, 'services/acp.mjs')], { cwd: root, env: { PATH, HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const waiting = new Map(); const events = []; const storage = new Map();
  let nextId = 1;
  const write = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    if (message.method === 'event') { events.push(message.params.data); return; }
    if (message.method === 'storage.get') return write({ id: message.id, result: storage.get(message.params.key) ?? null });
    if (message.method === 'storage.set') { storage.set(message.params.key, message.params.value); return write({ id: message.id, result: null }); }
    if (message.method === 'secrets.get') return write({ id: message.id, result: null });
    if (message.method) return;
    const waiter = waiting.get(message.id); waiting.delete(message.id);
    if (message.error) waiter?.reject(new Error(message.error.message)); else waiter?.resolve(message.result);
  });
  write({ method: 'canvastty.initialize', params: { apiVersion: 2, pluginId: manifest.id, serviceId: 'acp', dataDir: join(base, 'data'), locale: 'en', hostVersion: 'test' } });
  const request = (method, params) => new Promise((resolve, reject) => { const id = `t${nextId++}`; waiting.set(id, { resolve, reject }); write({ id, method, params }); });
  await conversation(request, () => events);
  const exited = new Promise(resolve => child.once('exit', resolve));
  write({ method: 'canvastty.shutdown' });
  await exited;
  await until(() => agentsAlive(), n => n === 0, 3_000);
});

test('the manifest passes CanvasTTY\'s own validator (CANVASTTY_REPO)', { skip: !process.env.CANVASTTY_REPO }, async () => {
  const { validatePluginManifest } = await import(join(process.env.CANVASTTY_REPO, 'src/main/services/PluginManager.ts'));
  const checked = validatePluginManifest(manifest);
  assert.deepEqual(checked.services.map(service => service.id), ['acp']);
  assert.deepEqual(checked.contributions.map(c => `${c.kind}:${c.id}`), ['canvas-app:conversations']);
  assert.equal(checked.settingsContribution, 'conversations');
});

test('through CanvasTTY\'s service supervisor: minimal env, a conversation, the key registered for redaction, stop leaves nothing (CANVASTTY_REPO)', { skip: !process.env.CANVASTTY_REPO }, async t => {
  const repo = process.env.CANVASTTY_REPO;
  const { PluginServiceSupervisor } = await import(join(repo, 'src/main/services/PluginServiceSupervisor.ts'));
  const { validatePluginManifest } = await import(join(repo, 'src/main/services/PluginManager.ts'));
  const checked = validatePluginManifest(manifest);
  const events = []; const registered = []; const storage = new Map();
  const supervisor = new PluginServiceSupervisor({
    command: process.execPath, hostVersion: '9.9.9', locale: () => 'en', stopGraceMs: 500,
    environment: { PATH, HOME: home, OPENAI_API_KEY: 'sk-must-not-pass-0000000000000000' },
    host: {
      storageGet: async (_plugin, key) => storage.get(key) ?? null, storageSet: async (_plugin, key, value) => { storage.set(key, value); },
      emit: (_plugin, _service, event, data) => { if (event === 'session') events.push(data); },
      registerSecrets: (_plugin, values) => registered.push(...values),
      secretGet: async (_plugin, key) => key === 'key.gemini' ? 'AIza-supervised-test-key-000000' : null
    }
  });
  t.after(() => supervisor.dispose());
  const entryPath = join(root, 'services/acp.mjs');
  await supervisor.sync([{ pluginId: checked.id, serviceId: 'acp', root, entryPath, sha256: createHash('sha256').update(readFileSync(entryPath)).digest('hex'), dataDir: join(base, 'core-data'), permissions: checked.permissions }]);
  await until(() => supervisor.running(checked.id, 'acp'), Boolean);
  const request = (method, params) => supervisor.request(checked.id, 'acp', method, params);
  await conversation(request, () => events);
  // A keyed conversation: the supervisor hands the key over and registers it for masking; the page sees it masked.
  const { sessionId } = await request('start', { agentId: 'gemini', cwd: project, account: 'key' });
  await until(() => request('session', { sessionId }), v => v.phase === 'idle');
  assert.ok(registered.includes('AIza-supervised-test-key-000000'));
  await request('confirm', { sessionId, model: 'fake-small' });
  await request('prompt', { sessionId, text: 'env' });
  const env = await until(() => request('session', { sessionId }), v => v.phase === 'done');
  assert.equal(env.items.at(-1).text, 'key=••••');
  await supervisor.dispose();
  await until(() => agentsAlive(), n => n === 0, 3_000);
});
