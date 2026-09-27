#!/usr/bin/env node
// A tiny fake ACP agent for tests and the hidden live check: ACP v1 over stdio, no network, no files except the
// one it is allowed to write. What it does depends on the prompt text:
//   (anything)  streams "Hello from the fake ACP agent." in chunks, with a plan
//   "write"     asks to write notes.txt (edit + diff); writes it only when allowed once
//   "sudo"      asks to run `sudo rm -rf /opt/fake-acp` (execute); runs nothing, only reports the answer
//   "outside"   asks to write <home>/fake-acp-outside.txt (edit outside the project)
//   "hold"      keeps the turn open until cancelled
//   "env"       reports the GEMINI_API_KEY it was given (to test masking)
//   "model"     switches its own model to fake-large mid-turn
//   "silent"    ends the turn with nothing (as a CLI does when its provider refused)
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const SESSION = 'fake-session-1';
let cwd = process.cwd();
let model = 'fake-small';
let nextId = 1000;
const waiting = new Map();
let turn = null;

const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const reply = (id, result) => send({ id, result });
const update = u => send({ method: 'session/update', params: { sessionId: SESSION, update: u } });
const say = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ask = params => new Promise(resolve => { const id = nextId++; waiting.set(id, resolve); send({ id, method: 'session/request_permission', params: { sessionId: SESSION, ...params } }); });
const models = () => [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: model, options: [{ value: 'fake-small', name: 'Fake Small' }, { value: 'fake-large', name: 'Fake Large' }] }];
const OPTIONS = [
  { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Never', kind: 'reject_always' }
];
const outcomeText = outcome => outcome?.outcome === 'selected' ? outcome.optionId : 'cancelled';

async function prompt(id, text) {
  turn = { id, cancelled: false };
  const mine = turn;
  const end = stopReason => { if (turn === mine) { turn = null; reply(id, { stopReason }); } };
  if (text.includes('hold')) { say('Holding…'); return; }
  if (text.includes('silent')) return end('end_turn');
  if (text.includes('model')) { model = 'fake-large'; update({ sessionUpdate: 'config_option_update', configOptions: models() }); await sleep(50); say('Switched.'); await sleep(200); return end('end_turn'); }
  if (text.includes('env')) { say(`key=${process.env.GEMINI_API_KEY ?? 'none'}`); return end('end_turn'); }
  if (text.includes('write') || text.includes('outside')) {
    const path = text.includes('outside') ? join(homedir(), 'fake-acp-outside.txt') : join(cwd, 'notes.txt');
    const toolCallId = `write-${nextId}`;
    update({ sessionUpdate: 'tool_call', toolCallId, title: `Write ${path}`, kind: 'edit', status: 'pending', locations: [{ path }], content: [{ type: 'diff', path, oldText: null, newText: 'hello from the fake agent\n' }], rawInput: { path } });
    const outcome = await ask({ toolCall: { toolCallId, title: `Write ${path}`, kind: 'edit', locations: [{ path }], content: [{ type: 'diff', path, oldText: null, newText: 'hello from the fake agent\n' }], rawInput: { path } }, options: OPTIONS });
    if (mine.cancelled) return;
    if (outcomeText(outcome) === 'allow-once') { writeFileSync(path, 'hello from the fake agent\n'); update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' }); say(`Wrote ${path}.`); }
    else { update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' }); say(`Did not write (${outcomeText(outcome)}).`); }
    return end('end_turn');
  }
  if (text.includes('sudo')) {
    const toolCallId = `run-${nextId}`;
    const command = 'sudo rm -rf /opt/fake-acp';
    update({ sessionUpdate: 'tool_call', toolCallId, title: command, kind: 'execute', status: 'pending', rawInput: { command } });
    const outcome = await ask({ toolCall: { toolCallId, title: command, kind: 'execute', rawInput: { command } }, options: OPTIONS });
    if (mine.cancelled) return;
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: outcomeText(outcome) === 'allow-once' ? 'completed' : 'failed' });
    say(`Command answer: ${outcomeText(outcome)}.`);
    return end('end_turn');
  }
  update({ sessionUpdate: 'plan', entries: [{ content: 'Greet the person', priority: 'high', status: 'in_progress' }, { content: 'Stop', priority: 'low', status: 'pending' }] });
  for (const part of ['Hello ', 'from the ', 'fake ACP ', 'agent.']) { if (mine.cancelled) return; say(part); await sleep(60); }
  update({ sessionUpdate: 'plan', entries: [{ content: 'Greet the person', priority: 'high', status: 'completed' }, { content: 'Stop', priority: 'low', status: 'completed' }] });
  end('end_turn');
}

createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === undefined) { const resolve = waiting.get(frame.id); waiting.delete(frame.id); resolve?.(frame.result?.outcome); return; }
  switch (frame.method) {
    case 'initialize': return reply(frame.id, { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] });
    case 'session/new': cwd = frame.params.cwd; return reply(frame.id, { sessionId: SESSION, configOptions: models() });
    case 'session/set_config_option': model = frame.params.value; return reply(frame.id, { configOptions: models() });
    case 'session/prompt': return void prompt(frame.id, frame.params.prompt.map(block => block.text ?? '').join(' '));
    case 'session/cancel': if (turn) { turn.cancelled = true; const id = turn.id; turn = null; reply(id, { stopReason: 'cancelled' }); } return;
    default: if (frame.id !== undefined) send({ id: frame.id, error: { code: -32601, message: 'unknown' } });
  }
}).on('close', () => process.exit(0));
