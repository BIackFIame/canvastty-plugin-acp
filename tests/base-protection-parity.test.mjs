// Parity of the plugin's copy of base protection (src/safety, copied from CanvasTTY core) with the core. The shared
// fixture holds every case the core's own base-protection tests check, with the core's answer recorded; the copy
// must answer each the same, and so must ACP permission requests that carry the same command or target. With
// CANVASTTY_REPO pointing at a core checkout, the core answers every case live too and the copied files must match
// its sources apart from the header and the one import.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkBaseProtection } from '../src/safety/baseProtection.ts';
import { acpPrivateData, checkAcpPermission } from '../src/service/tier1.ts';

const root = new URL('../', import.meta.url).pathname;
const fixture = JSON.parse(readFileSync(join(root, 'tests/fixtures/base-protection-cases.json'), 'utf8'));

/** The two folders the core tests build, rebuilt the same way (fake HOME, nothing real is read). */
function layouts() {
  const made = {};
  {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'acp-parity-base-')));
    const home = join(base, 'home');
    const project = join(base, 'project');
    const outside = join(base, 'elsewhere');
    for (const dir of [home, project, outside, join(project, 'src'), join(home, 'Downloads'), join(home, '.claude', 'plans'),
      join(home, '.claude', 'projects', 'p1', 'memory'), join(base, 'account-claude', 'plans')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(project, 'src', 'a.ts'), 'export const a = 1;\n');
    symlinkSync(outside, join(project, 'link-out'));
    symlinkSync(outside, join(project, 'node_modules'));
    symlinkSync('/etc', join(home, '.claude', 'plans', 'link'));
    made.base = { base, home, project };
  }
  {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'acp-parity-app-')));
    const home = join(base, 'home');
    const project = join(base, 'project');
    const userData = join(home, 'Library', 'Application Support', 'canvastty');
    const control = join(userData, 'agent-control');
    for (const dir of [project, join(project, 'src'), join(project, 'agent-control'), control, join(userData, 'plugin-secrets'),
      join(userData, 'account-homes', 'acct-1', '.claude'), join(userData, 'lifecycle', 'runtime')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(control, 'token-0123abcd'), 'fake-token\n', { mode: 0o600 });
    writeFileSync(join(control, 'connection.json'), '{}\n', { mode: 0o600 });
    writeFileSync(join(userData, 'settings.json'), '{}\n');
    writeFileSync(join(project, 'agent-control', 'token-1'), 'fixture\n');
    // Derived the way the service derives it from its data folder `<userData>/plugin-data/<id>`.
    made.app = { base, home, project, privateData: acpPrivateData(join(userData, 'plugin-data', 'canvastty-acp')) };
  }
  process.on('exit', () => { for (const { base } of Object.values(made)) rmSync(base, { recursive: true, force: true }); });
  return made;
}

const places = layouts();
const fill = (value, base) => JSON.parse(JSON.stringify(value).replaceAll('{base}', base));
const inputOf = (item) => {
  const place = places[item.layout];
  return {
    toolName: item.tool, toolInput: fill(item.input, place.base), root: place.project, home: place.home,
    ...(item.commandCwd ? { commandCwd: fill(item.commandCwd, place.base) } : {}),
    ...(item.agentRoots ? { agentRoots: fill(item.agentRoots, place.base) } : {}),
    ...(item.privateData ? { privateData: place.privateData } : {})
  };
};
const expected = (item) => item.expect === null ? null
  : { rule: item.expect.replace(/-temp$/u, ''), message: fill(fixture.messages[item.expect], places[item.layout].base) };
const label = (item) => `${item.layout} ${item.tool} ${JSON.stringify(item.input)}`;

test('the shared fixture covers every rule the core has, the newer ones included', () => {
  const rules = new Set(fixture.cases.map((item) => item.expect?.replace(/-temp$/u, '')).filter(Boolean));
  for (const rule of ['app-private', 'elevation', 'pipe-to-shell', 'download-exec', 'disk', 'fork-bomb', 'delete-outside', 'write-outside', 'unknown-target']) {
    assert.ok(rules.has(rule), rule);
  }
  const commands = fixture.cases.map((item) => item.input?.command).filter((command) => typeof command === 'string');
  for (const form of [/^OUT=\{base\}\/elsewhere; rm -rf "\$OUT"$/u, /^tar -xf a\.tar -C\{base\}\/elsewhere$/u, /^git -c alias\.x='!rm -rf/u, /^rm -rf "\$OUT"$/u]) {
    assert.ok(commands.some((command) => form.test(command)), String(form));
  }
  assert.ok(fixture.cases.length > 800);
});

test('the plugin\'s copy answers every fixture case as the core did (rule and message)', () => {
  const writeMessages = new Set([fixture.messages['write-outside'], fixture.messages['write-outside-temp']]);
  for (const item of fixture.cases) {
    const verdict = checkBaseProtection(inputOf(item));
    const want = expected(item);
    assert.equal(verdict?.rule ?? null, want?.rule ?? null, label(item));
    if (!want) continue;
    // Whether an outside write lands only in a temporary folder depends on this computer's temporary folders and, for
    // a Windows path read on macOS, on the folder the test runs from; the live check below compares it exactly.
    if (want.rule === 'write-outside') assert.ok(writeMessages.has(verdict.message), label(item));
    else assert.equal(verdict.message, want.message, label(item));
  }
});

test('an ACP permission request with the same command or target gets the same deny', () => {
  let checked = 0;
  for (const item of fixture.cases) {
    // ACP agents name no config folders of their own, so cases that depend on them are the core's hooks' business.
    if (item.agentRoots || !['Bash', 'Write'].includes(item.tool)) continue;
    const input = inputOf(item);
    const detail = item.tool === 'Bash'
      ? { kind: 'execute', rawInput: { ...input.toolInput, ...(input.commandCwd ? { cwd: input.commandCwd } : {}) }, locations: [] }
      : { kind: 'edit', rawInput: null, locations: [input.toolInput.file_path] };
    if (item.tool === 'Write' && input.commandCwd) continue;
    if (item.tool === 'Bash' && typeof input.toolInput.command !== 'string' && !Array.isArray(input.toolInput.command)) continue;
    const acp = checkAcpPermission({ toolCallId: 't', title: 'x', status: null, rawInputTruncated: false, rawInputIncomplete: false, diffs: [], contentTruncated: false, ...detail },
      input.root, input.home, input.privateData);
    assert.equal(acp?.rule ?? null, expected(item)?.rule ?? null, label(item));
    checked++;
  }
  assert.ok(checked > 700, `${checked} ACP cases`);
});

test('without a data folder under plugin-data, no private folder is guessed; the socket folders are still known', () => {
  assert.equal(acpPrivateData(undefined), undefined);
  assert.equal(acpPrivateData('/somewhere/data'), undefined);
  assert.equal(acpPrivateData('relative/plugin-data/x'), undefined);
  assert.deepEqual(acpPrivateData('/u/plugin-data/canvastty-acp').appRoots, ['/u']);
});

test('live parity with the core and identical sources (when CANVASTTY_REPO points at a checkout)', { skip: !process.env.CANVASTTY_REPO }, async () => {
  const repo = process.env.CANVASTTY_REPO;
  const core = await import(join(repo, 'src/main/services/safety/baseProtection.ts'));
  for (const item of fixture.cases) {
    const input = inputOf(item);
    const ours = checkBaseProtection(input);
    const theirs = core.checkBaseProtection(input);
    assert.deepEqual(ours && { rule: ours.rule, message: ours.message }, theirs && { rule: theirs.rule, message: theirs.message }, label(item));
  }
  const body = (text) => text.split('\n').filter((line) => !line.startsWith('// Copied ') && !line.startsWith('// differs.') && !line.startsWith('// pass a core hook')
    && !line.includes('path-inside.mjs')).join('\n');
  for (const file of ['shellParse', 'commandFacts', 'baseProtection']) {
    assert.equal(body(readFileSync(join(root, 'src/safety', `${file}.ts`), 'utf8')), body(readFileSync(join(repo, 'src/main/services/safety', `${file}.ts`), 'utf8')), `${file}.ts differs from core`);
  }
  assert.equal(body(readFileSync(join(root, 'src/safety/path-inside.mjs'), 'utf8')), body(readFileSync(join(repo, 'src/agent-runtime/path-inside.mjs'), 'utf8')));
});
