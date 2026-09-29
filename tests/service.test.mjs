// The conversation service with the fake ACP agent as a real child process: confirmation before prompts, streamed
// answers, plan, tool calls, allow once / reject once, base protection's automatic denies, cancel, model changes,
// keys from plugin secrets (masked) and cleanup.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AcpService } from '../src/service/acpService.ts';
import { trimItems } from '../src/shared/view.ts';

const FAKE = new URL('./fixtures/fake-acp-agent.mjs', import.meta.url).pathname;
const base = realpathSync(mkdtempSync(join(tmpdir(), 'acp-service-')));
const home = join(base, 'home');
const project = join(home, 'project');
const bin = join(base, 'bin');
mkdirSync(project, { recursive: true }); mkdirSync(bin);
symlinkSync(FAKE, join(bin, 'gemini'));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
// The fake agent's shebang needs node on PATH.
const PATH = `${bin}:${dirname(process.execPath)}`;

function fakeHost(secrets = {}) {
  const storage = new Map();
  const events = [];
  return {
    events, storage,
    callHost: async (method, params) => {
      if (method === 'storage.get') return storage.get(params.key) ?? null;
      if (method === 'storage.set') { storage.set(params.key, params.value); return null; }
      if (method === 'secrets.get') return secrets[params.key] ?? null;
      throw new Error(`unexpected host call ${method}`);
    },
    log() {}, emit: (event, data) => events.push({ event, data })
  };
}

async function until(read, check, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (check(value)) return value;
    if (Date.now() > end) throw new Error(`timed out; last: ${JSON.stringify(value).slice(0, 1_500)}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function setup(t, secrets) {
  const host = fakeHost(secrets);
  const service = new AcpService({ host, path: PATH, home, acp: { deadlines: { cancel: 1_000 } } });
  t.after(async () => { for (const view of (await service.state()).sessions) await service.close({ sessionId: view.id }).catch(() => undefined); });
  const view = id => service.session(id);
  const ready = id => until(() => view(id), v => v.phase === 'idle' || v.phase === 'done' || v.phase === 'failed');
  const turn = async (id, text) => { service.prompt({ sessionId: id, text }); await until(() => view(id), v => v.phase !== 'running'); return view(id); };
  const pending = id => until(() => view(id).items.find(item => item.type === 'permission' && item.state === 'pending'), Boolean);
  return { host, service, view, ready, turn, pending };
}

test('a conversation: confirm first, streamed answer with a plan, allow once writes, reject once does not, tier-1 is denied automatically', async t => {
  const { host, service, view, ready, turn, pending } = setup(t);
  const agents = (await service.state()).agents;
  assert.equal(agents.find(a => a.id === 'gemini').path, join(bin, 'gemini'));
  assert.equal(agents.find(a => a.id === 'kimi').path, null);
  await assert.rejects(service.start({ agentId: 'kimi', cwd: project }), /not installed/);
  await assert.rejects(service.start({ agentId: 'custom', cwd: project, command: 'fake-acp-agent.mjs' }), /full path/);
  await assert.rejects(service.start({ agentId: 'custom', cwd: join(project, 'missing'), command: FAKE }), /does not exist/);

  const { sessionId } = await service.start({ agentId: 'custom', cwd: project, command: FAKE });
  const started = await ready(sessionId);
  assert.equal(started.phase, 'idle'); assert.equal(started.effectiveModel, 'fake-small'); assert.equal(started.confirmed, null);
  assert.throws(() => service.prompt({ sessionId, text: 'hello' }), /Confirm the agent, account and model/);
  assert.throws(() => service.confirm({ sessionId, model: 'fake-large' }), /not the model/);
  service.confirm({ sessionId, model: 'fake-small' });

  const hello = await turn(sessionId, 'hello');
  assert.equal(hello.stopReason, 'end_turn');
  assert.deepEqual(hello.items.map(item => item.type), ['user', 'plan', 'agent']);
  assert.equal(hello.items[2].text, 'Hello from the fake ACP agent.');
  assert.deepEqual(hello.items[1].entries.map(e => e.status), ['completed', 'completed']);
  assert.ok(host.events.filter(e => e.event === 'session').length >= 3, 'streamed as several events');
  assert.ok(host.events.every(e => e.data.session.id === sessionId));

  service.prompt({ sessionId, text: 'write' });
  const ask = await pending(sessionId);
  assert.equal(ask.kind, 'edit'); assert.equal(ask.canAllow, true); assert.equal(ask.canReject, true);
  assert.equal(ask.diffs[0].newText, 'hello from the fake agent\n');
  assert.throws(() => service.answer({ sessionId, token: ask.token, choice: 'always' }), /Only allow once or reject once/);
  service.answer({ sessionId, token: ask.token, choice: 'allow' });
  const wrote = await until(() => view(sessionId), v => v.phase === 'done' && v.items.at(-1).type === 'agent' && /Wrote/.test(v.items.at(-1).text));
  assert.equal(wrote.items.find(i => i.id === ask.id).state, 'allowed');
  assert.equal(wrote.items.find(i => i.type === 'tool' && i.kind === 'edit').status, 'completed');
  assert.equal(existsSync(join(project, 'notes.txt')), true);
  rmSync(join(project, 'notes.txt'));

  service.prompt({ sessionId, text: 'write again' });
  const second = await pending(sessionId);
  service.answer({ sessionId, token: second.token, choice: 'reject' });
  const rejected = await until(() => view(sessionId), v => v.phase === 'done' && /Did not write \(reject-once\)/.test(v.items.at(-1).text ?? ''));
  assert.equal(rejected.items.find(i => i.id === second.id).state, 'rejected');
  assert.equal(existsSync(join(project, 'notes.txt')), false);

  const sudo = await turn(sessionId, 'sudo please');
  const blocked = sudo.items.findLast(i => i.type === 'permission');
  assert.equal(blocked.state, 'blocked'); assert.match(blocked.reason, /administrator rights/);
  assert.equal(blocked.command, 'sudo rm -rf /opt/fake-acp');
  assert.match(sudo.items.at(-1).text, /Command answer: reject-once/);

  const outside = await turn(sessionId, 'outside');
  assert.equal(outside.items.findLast(i => i.type === 'permission').state, 'blocked');
  assert.equal(existsSync(join(home, 'fake-acp-outside.txt')), false);

  await service.close({ sessionId });
  assert.equal((await service.state()).sessions.length, 0);
  assert.equal(host.events.at(-1).data.removed, true);
});

test('base protection off: the person sees the tier-1 request and answers it', async t => {
  const { host, service, ready, pending, view } = setup(t);
  await service.setBaseProtection(false);
  assert.equal(host.storage.get('baseProtection'), false);
  const { sessionId } = await service.start({ agentId: 'custom', cwd: project, command: FAKE });
  await ready(sessionId);
  service.confirm({ sessionId, model: 'fake-small' });
  service.prompt({ sessionId, text: 'sudo' });
  const ask = await pending(sessionId);
  assert.equal(ask.command, 'sudo rm -rf /opt/fake-acp');
  service.answer({ sessionId, token: ask.token, choice: 'reject' });
  await until(() => view(sessionId), v => /Command answer: reject-once/.test(v.items.at(-1).text ?? ''));
  await until(() => view(sessionId), v => v.phase === 'done');
  service.prompt({ sessionId, text: 'silent' });
  const silent = await until(() => view(sessionId), v => v.phase === 'done' && v.items.at(-1).type !== 'user');
  assert.match(silent.items.at(-1).text, /without an answer/);
});

test('cancel ends a held turn and settles its request; a model change needs a new confirmation', async t => {
  const { service, view, ready, turn } = setup(t);
  const { sessionId } = await service.start({ agentId: 'custom', cwd: project, command: FAKE });
  await ready(sessionId);
  service.confirm({ sessionId, model: 'fake-small' });
  service.prompt({ sessionId, text: 'hold' });
  await until(() => view(sessionId), v => v.phase === 'running' && v.items.some(i => i.type === 'agent'));
  service.cancel({ sessionId });
  const cancelled = await until(() => view(sessionId), v => v.phase === 'done');
  assert.equal(cancelled.stopReason, 'cancelled');

  // The agent switches its own model mid-turn: the turn is cancelled and the next prompt waits for a confirmation.
  const switched = await turn(sessionId, 'model');
  assert.equal(switched.effectiveModel, 'fake-large'); assert.equal(switched.confirmed, null);
  assert.equal(switched.stopReason, 'cancelled');
  assert.ok(switched.items.some(i => i.type === 'notice' && /Confirm the model again/.test(i.text)));
  assert.throws(() => service.prompt({ sessionId, text: 'hello' }), /Confirm/);

  // Choosing a model through the page also drops the confirmation.
  service.confirm({ sessionId, model: 'fake-large' });
  const changed = await service.setModel({ sessionId, value: 'fake-small' });
  assert.equal(changed.effectiveModel, 'fake-small'); assert.equal(changed.confirmed, null);
});

test('an API key comes only from this plugin\'s secrets, reaches only that agent\'s variable, and is masked', async t => {
  const key = 'AIza-fake-key-for-tests-0123456789';
  const { service, ready, turn } = setup(t, { 'key.gemini': key });
  assert.equal((await service.state()).agents.find(a => a.id === 'gemini').hasKey, true);
  await assert.rejects(service.start({ agentId: 'custom', cwd: project, command: FAKE, account: 'key' }), /no saved key/);
  const own = (await service.start({ agentId: 'gemini', cwd: project, account: 'own' })).sessionId;
  await ready(own);
  service.confirm({ sessionId: own, model: 'fake-small' });
  assert.equal((await turn(own, 'env')).items.at(-1).text, 'key=none', 'own sign-in gets no key');
  const keyed = (await service.start({ agentId: 'gemini', cwd: project, account: 'key' })).sessionId;
  await ready(keyed);
  service.confirm({ sessionId: keyed, model: 'fake-small' });
  const answer = await turn(keyed, 'env');
  assert.equal(answer.account, 'key');
  assert.equal(answer.profile, 'agent-config', 'the conversation says the agent follows its own permission config');
  assert.equal(answer.items.at(-1).text, 'key=••••', 'the agent got the key; the page sees it masked');
  assert.doesNotMatch(JSON.stringify(answer), /AIza-fake/);
});

test('the whole prompt is kept in the transcript, not a silent cut', async t => {
  const { service, view, ready } = setup(t);
  const { sessionId } = await service.start({ agentId: 'custom', cwd: project, command: FAKE });
  await ready(sessionId);
  service.confirm({ sessionId, model: 'fake-small' });
  const text = `${'q'.repeat(5_000)} end`;
  service.prompt({ sessionId, text });
  assert.equal(view(sessionId).items.at(-1).text, text);
  await until(() => view(sessionId), v => v.phase !== 'running');
});

test('parallel starts with a saved key cannot pass the conversation limit while the key is read', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const host = fakeHost();
  const read = host.callHost;
  host.callHost = async (method, params) => method === 'secrets.get' ? (await gate, 'fake-key-for-tests-0123') : read(method, params);
  // Agents that never answer: the limit is about processes, not about a finished handshake.
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit('exit', 0)); return true; };
    return child;
  };
  const service = new AcpService({ host, path: PATH, home, acp: { spawn } });
  t.after(async () => { for (const view of (await service.state()).sessions) await service.close({ sessionId: view.id }).catch(() => undefined); });
  const settled = Promise.allSettled(Array.from({ length: 9 }, () => service.start({ agentId: 'gemini', cwd: project, account: 'key' })));
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  release();
  const results = await settled;
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 8);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /At most 8 conversations/);
  // A closing conversation still counts until its agent has stopped.
  const [first] = (await service.state()).sessions;
  const closing = service.close({ sessionId: first.id });
  await assert.rejects(service.start({ agentId: 'gemini', cwd: project, account: 'key' }), /At most 8/);
  await closing;
});

test('the transcript drops its oldest items but never a permission still waiting for an answer', () => {
  const items = [{ id: 'p', type: 'permission', state: 'pending' }, { id: 'done', type: 'permission', state: 'allowed' }];
  for (let i = 0; i < 300; i++) items.push({ id: `n${i}`, type: 'notice', tone: 'info', text: String(i) });
  trimItems(items, 300);
  assert.equal(items.length, 300);
  assert.equal(items[0].id, 'p');
  assert.equal(items.some(item => item.id === 'done'), false);
  assert.equal(items.at(-1).id, 'n299');
});
