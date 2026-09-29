// The ACP client against fake agent processes (ported from CanvasTTY's #67 acp-integration and acp-process-tree
// tests): capabilities, no login, model negotiation, exact permission options, cancellation, protocol failures and
// process-group cleanup.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AcpClient } from '../src/service/acpClient.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));
const OPTIONS = [{ optionId: 'vendor-allow-exact', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Reject', kind: 'reject_once' }];

function fakeAgent(options = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  child.frames = []; child.killed = false;
  child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('exit', 0)); return true; };
  child.frame = frame => child.stdout.write(Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`));
  child.reply = (id, result) => child.frame({ id, result });
  child.update = update => child.frame({ method: 'session/update', params: { sessionId: 'fixture-session', update } });
  let buffer = '';
  child.stdin.on('data', chunk => {
    buffer += chunk; let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const frame = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); child.frames.push(frame);
      queueMicrotask(() => {
        if (options.onFrame?.(frame, child)) return;
        if (frame.method === 'initialize') child.reply(frame.id, { protocolVersion: 1, agentCapabilities: {}, authMethods: options.authMethods ?? [] });
        if (frame.method === 'authenticate') child.reply(frame.id, {});
        if (frame.method === 'session/new') child.reply(frame.id, { sessionId: 'fixture-session', configOptions: [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'model-a', options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] }] });
        if (frame.method === 'session/set_config_option') child.reply(frame.id, { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: options.ignoreModel ? 'model-a' : frame.params.value, options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] }] });
        if (frame.method === 'session/prompt') { child.prompt = frame; if (!options.hold) { child.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Visible answer ✓' } }); child.reply(frame.id, { stopReason: 'end_turn' }); } }
        if (frame.method === 'session/cancel' && child.prompt && !options.ignoreCancel) child.reply(child.prompt.id, { stopReason: 'cancelled' });
      });
    }
  });
  return child;
}

function client(t, options = {}, launch = {}) {
  const events = { states: [], text: '', permissions: [], gone: [], tools: [], exits: 0 };
  let child;
  let confirmed = options.confirmed ?? 'model-a';
  const acp = new AcpClient({
    command: '/fixture/agent', args: ['acp'], cwd: process.cwd(), environment: {}, agentId: 'kimi',
    onState: state => events.states.push(state), onText: text => { events.text += text; },
    onToolCall: detail => events.tools.push(detail),
    onPermission: (token, detail, offered) => events.permissions.push({ token, detail, offered }),
    onPermissionGone: (token, why) => events.gone.push({ token, why }),
    checkModel: value => { if (value !== confirmed) throw new Error('not confirmed'); },
    onExit: () => { events.exits++; },
    ...launch
  }, { spawn: (command, args, config) => { child = fakeAgent(options); child.launch = { command, args, config }; return child; }, deadlines: options.deadlines });
  t.after(() => acp.dispose());
  return { acp, events, child: () => child, confirm: value => { confirmed = value; } };
}

test('initialize offers no fs or terminal, starts no login, and reports the agent\'s model', async t => {
  const { acp, events, child } = client(t);
  await acp.ready;
  const init = child().frames[0];
  assert.equal(init.method, 'initialize');
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.equal(child().frames.some(frame => frame.method === 'authenticate'), false);
  assert.deepEqual(child().frames.find(frame => frame.method === 'session/new').params, { cwd: process.cwd(), mcpServers: [] });
  const last = events.states.at(-1);
  assert.equal(last.phase, 'idle'); assert.equal(last.effectiveModel, 'model-a');
  assert.deepEqual(last.models.map(m => m.value), ['model-a', 'model-b']);
});

test('only Cursor gets its documented existing-login check; advertised login methods never run', async t => {
  const methods = [{ id: 'cursor_login', name: 'Login' }, { id: 'oauth', name: 'Browser login' }];
  const kimi = client(t, { authMethods: methods });
  await kimi.acp.ready;
  assert.equal(kimi.child().frames.some(frame => frame.method === 'authenticate'), false);
  const cursor = client(t, { authMethods: methods }, { agentId: 'cursor' });
  await cursor.acp.ready;
  assert.deepEqual(cursor.child().frames.filter(frame => frame.method === 'authenticate').map(frame => frame.params), [{ methodId: 'cursor_login' }]);
});

test('a prompt needs the confirmed model; streamed text and the stop reason arrive; the process stays', async t => {
  const { acp, events, child, confirm } = client(t, { confirmed: 'model-b' });
  await acp.ready;
  assert.throws(() => acp.send('Hi'), /not confirmed/);
  assert.equal(child().frames.some(frame => frame.method === 'session/prompt'), false);
  confirm('model-a');
  acp.send('Hi'); await tick(); await tick();
  assert.equal(events.text, 'Visible answer ✓');
  assert.equal(events.states.at(-1).phase, 'done'); assert.equal(events.states.at(-1).stopReason, 'end_turn');
  assert.equal(child().killed, false);
  assert.throws(() => acp.send(''), /1–65536/);
});

test('model changes go through set_config_option and count only when the agent confirms them', async t => {
  const ok = client(t);
  await ok.acp.ready;
  await ok.acp.setModel('model-b');
  assert.equal(ok.events.states.at(-1).effectiveModel, 'model-b');
  await assert.rejects(ok.acp.setModel('model-z'), /does not offer/);
  const ignored = client(t, { ignoreModel: true });
  await ignored.acp.ready;
  await assert.rejects(ignored.acp.setModel('model-b'), /did not confirm/);
});

test('the agent switching model mid-turn to one not confirmed cancels the turn', async t => {
  const { acp, events, child } = client(t, { hold: true });
  await acp.ready;
  acp.send('Go'); await tick();
  child().update({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'model-b', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] }] });
  await tick(); await tick();
  assert.equal(child().frames.some(frame => frame.method === 'session/cancel'), true);
  assert.match(events.states.at(-1).error ?? '', /did not confirm/);
  await tick();
  assert.equal(events.states.at(-1).stopReason, 'cancelled');
});

test('permissions need the exact offered option of the exact kind; cancel answers pending ones cancelled and keeps the session', async t => {
  const { acp, events, child } = client(t, { hold: true });
  await acp.ready;
  acp.send('Wait'); await tick();
  child().frame({ id: 'p1', method: 'session/request_permission', params: { sessionId: 'fixture-session', toolCall: { title: 'Write selected file', kind: 'edit', rawInput: { path: 'a.txt' }, content: [{ type: 'diff', path: 'a.txt', oldText: 'x', newText: 'y' }] }, options: OPTIONS } });
  await tick();
  const [first] = events.permissions;
  assert.equal(first.detail.kind, 'edit'); assert.deepEqual(first.detail.diffs, [{ path: 'a.txt', oldText: 'x', newText: 'y' }]);
  assert.throws(() => acp.decide(first.token, 'allow_once', 'allow_once'), /not offered/);
  assert.throws(() => acp.decide(first.token, 'vendor-allow-exact', 'reject_once'), /not offered/);
  acp.decide(first.token, 'vendor-allow-exact', 'allow_once'); await tick();
  assert.deepEqual(child().frames.find(frame => frame.id === 'p1').result, { outcome: { outcome: 'selected', optionId: 'vendor-allow-exact' } });
  assert.throws(() => acp.decide(first.token, 'vendor-allow-exact', 'allow_once'), /gone/);
  child().frame({ id: 'p2', method: 'session/request_permission', params: { sessionId: 'fixture-session', toolCall: { title: 'Run' }, options: OPTIONS } });
  await tick();
  acp.cancel(); await tick(); await tick();
  assert.deepEqual(child().frames.find(frame => frame.id === 'p2').result, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(events.gone.map(g => g.why), ['settled']);
  assert.equal(events.states.at(-1).stopReason, 'cancelled'); assert.equal(child().killed, false);
});

test('a request outside a turn, for a foreign session, or with bad options is answered cancelled; dismiss answers cancelled', async t => {
  const { acp, events, child } = client(t, { hold: true });
  await acp.ready;
  child().frame({ id: 'idle', method: 'session/request_permission', params: { sessionId: 'fixture-session', options: OPTIONS } });
  await tick();
  acp.send('Wait'); await tick();
  child().frame({ id: 'bad', method: 'session/request_permission', params: { sessionId: 'fixture-session', options: [{ optionId: 'x', name: 'X', kind: 'yolo' }] } });
  child().frame({ id: 'ok', method: 'session/request_permission', params: { sessionId: 'fixture-session', options: OPTIONS } });
  await tick();
  acp.dismiss(events.permissions[0].token); await tick();
  for (const id of ['idle', 'bad', 'ok']) assert.deepEqual(child().frames.find(frame => frame.id === id).result, { outcome: { outcome: 'cancelled' } }, id);
  assert.equal(events.permissions.length, 1);
});

test('an unanswered permission expires as cancelled, never as allowed', async t => {
  const { acp, events, child } = client(t, { hold: true, deadlines: { permission: 30 } });
  await acp.ready;
  acp.send('Wait'); await tick();
  child().frame({ id: 7, method: 'session/request_permission', params: { sessionId: 'fixture-session', options: OPTIONS } });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(child().frames.find(frame => frame.id === 7).result, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(events.gone.map(g => g.why), ['expired']);
});

test('an agent that ignores cancel is stopped after the cancel deadline', async t => {
  const { acp, events, child } = client(t, { hold: true, ignoreCancel: true, deadlines: { cancel: 30 } });
  await acp.ready;
  acp.send('Wait'); await tick();
  acp.cancel();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(events.states.at(-1).phase, 'failed'); assert.equal(child().killed, true);
  await acp.stopped; assert.equal(events.exits, 1);
});

test('client methods are refused; invalid JSON, oversized frames and foreign updates stop the process', async t => {
  const first = client(t);
  await first.acp.ready;
  first.child().frame({ id: 9, method: 'fs/read_text_file', params: { sessionId: 'fixture-session', path: '/etc/passwd' } });
  await tick();
  assert.equal(first.child().frames.find(frame => frame.id === 9).error.code, -32601);
  first.child().stdout.write('not json\n'); await tick();
  assert.equal(first.events.states.at(-1).phase, 'failed'); assert.equal(first.child().killed, true);

  const second = client(t);
  await second.acp.ready;
  second.child().stdout.write(Buffer.alloc(1_048_577, 0x61)); await tick();
  assert.match(second.events.states.at(-1).error, /oversized/);

  const third = client(t);
  await third.acp.ready;
  third.child().frame({ method: 'session/update', params: { sessionId: 'other', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } } } });
  await tick();
  assert.equal(third.events.states.at(-1).phase, 'failed');
});

test('tool calls pass kind, title, status, locations and bounded diffs; raw input stays bounded', async t => {
  const { acp, events, child } = client(t, { hold: true });
  await acp.ready;
  acp.send('Go'); await tick();
  child().update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run tests', kind: 'execute', status: 'pending', rawInput: { command: 'npm test', blob: 'x'.repeat(20_000) }, locations: [{ path: '/a' }] });
  await tick();
  const [tool] = events.tools;
  assert.equal(tool.kind, 'execute'); assert.equal(tool.title, 'Run tests'); assert.equal(tool.status, 'pending'); assert.deepEqual(tool.locations, ['/a']);
  assert.deepEqual(tool.rawInput, { command: 'npm test' }, 'only the fields base protection reads are kept');
  assert.equal(tool.rawInputTruncated, true); assert.equal(tool.rawInputIncomplete, false);
});

test('closing stops the owned POSIX tool group even when a tool ignores SIGTERM', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'canvastty-acp-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = join(root, 'escaped-tool');
  const script = join(root, 'fake-acp.mjs');
  const tool = `process.on('SIGTERM', () => {}); process.stdout.write('ready'); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'still running'), 1600); setTimeout(() => process.exit(), 1900);`;
  await writeFile(script, `import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
createInterface({input:process.stdin}).on('line', line => { const f=JSON.parse(line);
if(f.method==='initialize') send(f.id,{protocolVersion:1,agentCapabilities:{}});
if(f.method==='session/new') {
  const child = spawn(process.execPath,['-e',${JSON.stringify(tool)}],{stdio:['ignore','pipe','ignore']});
  child.stdout.once('data', () => send(f.id,{sessionId:'fixture'}));
}});`);
  let exits = 0;
  const acp = new AcpClient({ command: process.execPath, args: [script], cwd: root, environment: {}, agentId: 'kimi', checkModel() {}, onState() {}, onText() {}, onExit() { exits++; } });
  t.after(() => acp.dispose());
  await acp.ready; acp.dispose(); await acp.stopped;
  assert.equal(exits, 1);
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.equal(await stat(marker).then(() => true, () => false), false, 'a tool outlived its ACP process group');
});

test('the agent\'s request ids count only while open: thousands of answered requests are not refused', async t => {
  const { acp, events, child } = client(t);
  await acp.ready;
  for (let id = 1; id <= 5_000; id++) child().frame({ id: `ask-${id}`, method: 'cursor/ask_question', params: {} });
  await tick(); await tick();
  assert.notEqual(events.states.at(-1).phase, 'failed');
  assert.equal(child().frames.filter(frame => String(frame.id).startsWith('ask-')).length, 5_000);
});

test('a frame arriving in many small chunks is read once whole', async t => {
  const { acp, events, child } = client(t, { hold: true });
  await acp.ready;
  acp.send('Go'); await tick();
  const text = 'y'.repeat(200_000);
  const frame = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })}\n`);
  for (let at = 0; at < frame.length; at += 1_000) child().stdout.write(frame.subarray(at, at + 1_000));
  await tick();
  assert.equal(events.text.length, 65_536);
  assert.equal(events.states.at(-1).phase, 'running');
});
