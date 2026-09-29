// A deliberately narrow ACP v1 client (Agent Client Protocol: JSON-RPC 2.0 lines over the agent's stdio), ported
// from CanvasTTY's #67 ACPAdapter (restack/31-collect-results src/main/services/ACPAdapter.ts). It runs in the
// plugin service, spawns the agent CLI as its own child in its own process group, and offers the agent no
// filesystem or terminal handlers. It never starts a login: only Cursor's documented existing-login check.
// Changes from the chain: no session/load, MCP servers or orchestration; plan and tool-call updates are passed on
// (bounded) for the conversation page; a permission can also be answered `cancelled` (automatic deny when the agent
// offers no reject-once option).
import { spawn as spawnChild } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const MAX_FRAME = 1_048_576;
const MAX_PROMPT = 65_536;
const MAX_PENDING = 64;
export const LIMITS = Object.freeze({ rawInputBytes: 16_384, contentChars: 16_384, locations: 32, pathChars: 4_096, commandChars: 65_536, args: 256 });
/** The rawInput fields base protection reads; kept even when the whole input is over its bound. */
export const COMMAND_KEYS = ['command', 'cmd'] as const;
export const PATH_KEYS = ['cwd', 'path', 'file_path', 'filePath', 'abs_path', 'source', 'destination', 'target'] as const;
export const ACP_TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'] as const;
export type AcpToolKind = typeof ACP_TOOL_KINDS[number];
export const STOP_REASONS = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'] as const;

type Json = Record<string, unknown>;
type RpcId = string | number;
export type AcpProcess = Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr' | 'on' | 'removeListener' | 'kill' | 'pid'>;
export type Deadline = 'initialize' | 'authenticate' | 'session' | 'turn' | 'turnTotal' | 'permission' | 'cancel';
export interface AcpOptions {
  spawn?: (command: string, args: string[], options: { cwd: string; env: Record<string, string>; stdio: 'pipe' }) => AcpProcess;
  /** `turn` is the silence allowed within a turn, `turnTotal` its overall cap; either cancels the turn, not the process. */
  deadlines?: Partial<Record<Deadline, number>>;
}
export interface AcpModelOption { value: string; name: string }
export interface AcpPermissionOption { optionId: string; name: string; kind: string }
export interface AcpState {
  phase: 'starting' | 'idle' | 'running' | 'done' | 'failed';
  models: AcpModelOption[]; effectiveModel?: string; stopReason?: string; error?: string;
}
/** What a tool call or permission request asks for, bounded. */
export interface AcpToolDetail {
  toolCallId: string | null;
  kind: AcpToolKind | null;
  title: string | null;
  status: string | null;
  /** The parsed `rawInput` when its JSON fits the bound; otherwise only its command and path fields, with `rawInputTruncated`. */
  rawInput: unknown;
  rawInputTruncated: boolean;
  /** A command or path field itself was over its bound (or not plain text), so what the call targets is not known. */
  rawInputIncomplete: boolean;
  locations: string[];
  diffs: Array<{ path: string; oldText: string | null; newText: string }>;
  contentTruncated: boolean;
}
export interface AcpLaunch {
  command: string; args: string[]; cwd: string; environment: Record<string, string>;
  /** Cursor alone gets its documented existing-login check. */
  agentId: string;
  onState(state: AcpState): void;
  onText(text: string): void;
  onPlan?(entries: Array<{ content: string; status: string; priority: string }>): void;
  onToolCall?(update: AcpToolDetail, created: boolean): void;
  /** A new pending permission. Answer with decide() or dismiss(). */
  onPermission?(token: string, detail: AcpToolDetail, options: AcpPermissionOption[]): void;
  /** A pending permission ended without an answer (turn over, cancelled, expired). */
  onPermissionGone?(token: string, why: 'expired' | 'settled'): void;
  /** Throws when the agent's model is not acceptable (the person has not confirmed it); cancels a running turn. */
  checkModel(value: string | undefined): void;
  onExit(): void | Promise<void>;
}
interface Pending { resolve(value: Json): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> }
interface Permission { wireId: RpcId; options: AcpPermissionOption[]; timer: ReturnType<typeof setTimeout> }

export class AcpClient {
  readonly ready: Promise<void>;
  private resolveStopped!: () => void;
  readonly stopped = new Promise<void>(resolve => { this.resolveStopped = resolve; });
  private readonly child: AcpProcess;
  private readonly launch: AcpLaunch;
  private readonly deadlines: Record<Deadline, number>;
  private pending = new Map<RpcId, Pending>();
  private permissions = new Map<string, Permission>();
  /** Ids of the agent's requests not answered yet (a reused id is refused only while the first is open). */
  private incomingIds = new Set<RpcId>();
  private nextId = 1;
  /** The frame being received, as chunks joined once at its newline. */
  private chunks: Buffer[] = [];
  private buffered = 0;
  private sessionId?: string;
  private modelConfigId?: string;
  private legacyModels = false;
  private closed = false;
  private exited = false;
  private turn = false;
  private changingModel = false;
  private cancelTimer?: ReturnType<typeof setTimeout>;
  private turnIdleTimer?: ReturnType<typeof setTimeout>;
  private turnTotalTimer?: ReturnType<typeof setTimeout>;
  private killTimer?: ReturnType<typeof setTimeout>;
  private groupCheckTimer?: ReturnType<typeof setTimeout>;
  private readonly processGroup?: number;
  private state: AcpState = { phase: 'starting', models: [] };
  private readonly onData = (data: Buffer): void => this.receive(data);
  private readonly onStderr = (): void => { /* Drained, never shown: diagnostics may contain credentials. */ };
  private readonly onError = (): void => this.fail('The agent process failed. Check the installed CLI and its own sign-in.');
  private readonly onProcessExit = (): void => {
    if (this.exited) return;
    this.exited = true;
    this.fail('The agent process exited.', false);
    if (!this.processGroup) { this.finishExit(); return; }
    // The leader is gone; its tools may not be. Stop the whole group and wait until it is empty.
    this.signal('SIGTERM'); this.armKill();
    const deadline = Date.now() + 5_000;
    const confirm = (): void => {
      if (!this.groupAlive() || Date.now() >= deadline) { this.finishExit(); return; }
      this.groupCheckTimer = setTimeout(confirm, 25);
    };
    confirm();
  };

  constructor(launch: AcpLaunch, options: AcpOptions = {}) {
    this.launch = launch;
    this.deadlines = { initialize: 15_000, authenticate: 15_000, session: 15_000, turn: 1_800_000, turnTotal: 14_400_000, permission: 120_000, cancel: 2_000, ...options.deadlines };
    if (!options.spawn && process.platform === 'win32') throw new Error('ACP process-tree cleanup is not verified on Windows.');
    this.child = (options.spawn ?? ((command, args, config) => spawnChild(command, args, { ...config, detached: true, windowsHide: true })))(launch.command, launch.args, { cwd: launch.cwd, env: launch.environment, stdio: 'pipe' });
    if (!options.spawn) this.processGroup = this.child.pid;
    this.child.stdout.on('data', this.onData); this.child.stderr.on('data', this.onStderr);
    this.child.on('error', this.onError); this.child.on('exit', this.onProcessExit); this.child.on('close', this.onProcessExit);
    this.child.stdin.on('error', this.onError); this.child.stdout.on('error', this.onError); this.child.stderr.on('error', this.onError);
    this.ready = this.initialize().catch(error => { this.fail(error instanceof Error ? error.message : 'ACP initialization failed.'); throw error; });
    void this.ready.catch(() => undefined);
  }

  get pid(): number | undefined { return this.child.pid; }
  snapshot(): AcpState { return structuredClone(this.state); }

  private async initialize(): Promise<void> {
    const result = await this.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'canvastty-acp', version: '0.1.0' } }, this.deadlines.initialize);
    if (result.protocolVersion !== 1) throw new Error('The agent does not speak ACP protocol version 1.');
    const methods = Array.isArray(result.authMethods) ? result.authMethods : [];
    // Only Cursor's documented existing-login check. Never run advertised login commands.
    if (this.launch.agentId === 'cursor' && methods.some(m => record(m)?.id === 'cursor_login')) await this.call('authenticate', { methodId: 'cursor_login' }, this.deadlines.authenticate);
    const session = await this.call('session/new', { cwd: this.launch.cwd, mcpServers: [] }, this.deadlines.session);
    if (!validString(session.sessionId, 512)) throw new Error('The agent returned an invalid session id.');
    this.sessionId = session.sessionId;
    this.controls(session);
    if (this.closed) throw new Error('The session closed while starting.');
    this.state.phase = 'idle'; this.publish();
  }

  send(text: string): void {
    assertPrompt(text);
    if (this.closed || this.state.phase === 'starting') throw new Error('The agent is not ready.');
    if (this.turn || this.changingModel) throw new Error('The agent is still answering or changing its model.');
    this.launch.checkModel(this.state.effectiveModel);
    this.turn = true; this.state.phase = 'running'; delete this.state.stopReason; delete this.state.error;
    this.publish();
    // A working agent may take hours; only silence or the overall cap ends a turn, by cancelling it.
    this.turnIdleTimer = this.watch(() => this.expireTurn('The agent reported no progress for too long; the turn was cancelled.', true), this.deadlines.turn);
    this.turnTotalTimer = this.watch(() => this.expireTurn('The turn reached its time limit and was cancelled.', false), this.deadlines.turnTotal);
    void this.call('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] }).then(result => {
      if (this.closed) return;
      if (!(STOP_REASONS as readonly unknown[]).includes(result.stopReason)) throw new Error('The agent returned an invalid stop reason.');
      this.turn = false; this.clearTurnWatch(); this.clearCancel(); this.settlePermissions();
      this.state.phase = 'done'; this.state.stopReason = String(result.stopReason); this.publish();
    }).catch(error => this.fail(error instanceof Error ? error.message : 'The prompt failed.'));
  }

  /** Graceful first: session/cancel keeps the process and its session; the process stops only if the agent ignores it. */
  cancel(): void {
    if (this.closed || !this.turn || this.cancelTimer) return;
    this.settlePermissions();
    this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
    this.cancelTimer = setTimeout(() => this.fail('The agent did not stop its turn in time; its process was stopped.'), this.deadlines.cancel);
  }

  /** `expectedKind`: the answer counts only when the option is exactly that kind (allow_once / reject_once). */
  decide(token: string, optionId: string, expectedKind: 'allow_once' | 'reject_once'): void {
    const permission = this.permissions.get(token);
    const option = permission?.options.find(o => o.optionId === optionId);
    if (!this.turn || !permission || !option || option.kind !== expectedKind) throw new Error('This permission request is gone or the option is not offered.');
    this.permissions.delete(token); clearTimeout(permission.timer);
    this.reply(permission.wireId, { outcome: { outcome: 'selected', optionId } }); this.touchTurn();
  }

  /** Answers a pending permission `cancelled` (nothing selected). */
  dismiss(token: string): void {
    const permission = this.permissions.get(token);
    if (!permission) return;
    this.permissions.delete(token); clearTimeout(permission.timer);
    this.reply(permission.wireId, { outcome: { outcome: 'cancelled' } }); this.touchTurn();
  }

  async setModel(value: string): Promise<void> {
    if (this.closed || this.state.phase === 'starting' || this.turn || this.changingModel) throw new Error('The model can only change between turns.');
    if (!this.state.models.some(option => option.value === value)) throw new Error('The agent does not offer this model.');
    this.changingModel = true;
    try {
      if (this.modelConfigId) this.controls(await this.call('session/set_config_option', { sessionId: this.sessionId, configId: this.modelConfigId, value }, this.deadlines.session));
      else if (this.legacyModels && this.launch.agentId === 'cursor') await this.call('session/set_model', { sessionId: this.sessionId, modelId: value }, this.deadlines.session);
      else throw new Error('This agent does not let clients choose a model.');
      // A nominal success is not evidence; only the agent's reported model counts.
      if (this.state.effectiveModel !== value) throw new Error('The agent did not confirm the selected model.');
    } finally { this.changingModel = false; }
  }

  dispose(): void { this.fail('Conversation closed.'); }

  private controls(response: Json): void {
    let models: AcpModelOption[] = [], current: string | undefined;
    this.modelConfigId = undefined; this.legacyModels = false;
    if (Array.isArray(response.configOptions)) {
      const model = response.configOptions.map(record).find(item => item?.category === 'model');
      if (model?.type === 'select' && validString(model.id, 256) && Array.isArray(model.options)) {
        const offered = model.options.flatMap(o => { const item = record(o); return Array.isArray(item?.options) ? item.options : [o]; });
        if (offered.length > 512) throw new Error('The agent offers too many models.');
        models = offered.map(record).filter((o): o is Json => !!o && validString(o.value, 1024) && validString(o.name, 256)).map(o => ({ value: o.value as string, name: o.name as string }));
        if (new Set(models.map(o => o.value)).size !== models.length) throw new Error('The agent\'s model list is ambiguous.');
        if (typeof model.currentValue === 'string' && models.some(o => o.value === model.currentValue)) current = model.currentValue;
        this.modelConfigId = model.id;
      }
    } else if (this.launch.agentId === 'cursor') {
      const legacy = record(response.models);
      if (legacy && Array.isArray(legacy.availableModels) && legacy.availableModels.length <= 512) {
        models = legacy.availableModels.map(record).filter((o): o is Json => !!o && validString(o.modelId, 1024) && validString(o.name, 256)).map(o => ({ value: o.modelId as string, name: o.name as string }));
        if (models.some(o => o.value === legacy.currentModelId)) current = legacy.currentModelId as string;
        this.legacyModels = true;
      }
    }
    this.state.models = models;
    if (current === undefined) delete this.state.effectiveModel; else this.state.effectiveModel = current;
    if (this.state.phase !== 'starting') this.checkChangedModel();
    this.publish();
  }

  private checkChangedModel(): void {
    if (!this.turn) return;
    try { this.launch.checkModel(this.state.effectiveModel); }
    catch { this.state.error = 'The agent switched to a model you did not confirm; the turn was cancelled.'; this.cancel(); }
  }

  private receive(chunk: Buffer): void {
    if (this.closed) return;
    // Hold at most one bounded frame, even when the process emits a giant chunk; join its chunks once.
    try {
      let rest = chunk;
      for (let newline = rest.indexOf(10); newline >= 0; newline = rest.indexOf(10)) {
        const part = rest.subarray(0, newline);
        rest = rest.subarray(newline + 1);
        if (this.buffered + part.length > MAX_FRAME) throw new Error('frame');
        const line = this.chunks.length ? Buffer.concat([...this.chunks, part]) : part;
        this.chunks = []; this.buffered = 0;
        if (!line.length) throw new Error('empty');
        this.message(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)));
        if (this.closed) return;
      }
      if (!rest.length) return;
      if (this.buffered + rest.length > MAX_FRAME) throw new Error('frame');
      this.chunks.push(Buffer.from(rest)); this.buffered += rest.length;
    } catch { this.fail('The agent sent invalid JSON-RPC, invalid UTF-8 or an oversized message.'); }
  }

  private message(raw: unknown): void {
    const message = record(raw);
    if (!message || message.jsonrpc !== '2.0') throw new Error('Invalid JSON-RPC.');
    const hasId = Object.hasOwn(message, 'id');
    if (hasId && !(typeof message.id === 'string' && message.id.length <= 256 || typeof message.id === 'number' && Number.isSafeInteger(message.id))) throw new Error('Invalid RPC id.');
    this.touchTurn();
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) throw new Error('Invalid RPC request.');
      const params = record(message.params) ?? {};
      if (hasId) {
        const id = message.id as RpcId;
        if (this.incomingIds.has(id) || this.incomingIds.size >= MAX_PENDING) throw new Error('Duplicate or excessive request ids.');
        this.incomingIds.add(id);
        if (message.method === 'session/request_permission') { this.permission(id, params); return; }
        if (message.method === 'cursor/ask_question' || message.method === 'cursor/create_plan') { this.reply(id, { outcome: { outcome: 'cancelled' } }); return; }
        // No filesystem, terminal or other client methods.
        this.incomingIds.delete(id);
        this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Client method unavailable.' } }); return;
      }
      if (message.method === 'session/update') this.update(params);
      return;
    }
    if (!hasId || Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) throw new Error('Invalid RPC response.');
    const pending = this.pending.get(message.id as RpcId); if (!pending) throw new Error('Unknown RPC response id.');
    this.pending.delete(message.id as RpcId); clearTimeout(pending.timer);
    if (message.error !== undefined) {
      const error = record(message.error);
      pending.reject(new Error(`The agent refused the request (code ${typeof error?.code === 'number' ? error.code : 'unknown'}). Check its own sign-in and model access; CanvasTTY never starts a login.`));
    } else {
      const result = record(message.result); if (!result) { pending.reject(new Error('Invalid ACP result.')); throw new Error('Invalid result.'); }
      pending.resolve(result);
    }
  }

  private update(params: Json): void {
    if (!this.sessionId || params.sessionId !== this.sessionId) throw new Error('Foreign session update.');
    const update = record(params.update); if (!update) throw new Error('Invalid update.');
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk') {
      const content = record(update.content);
      if (this.turn && content?.type === 'text' && typeof content.text === 'string') this.launch.onText(content.text.slice(0, 65_536));
    } else if (kind === 'plan' && Array.isArray(update.entries)) {
      const entries = update.entries.slice(0, 64).map(record).filter((e): e is Json => !!e && typeof e.content === 'string')
        .map(e => ({ content: (e.content as string).slice(0, 1_000), status: validString(e.status, 32) ? e.status : 'pending', priority: validString(e.priority, 32) ? e.priority : 'medium' }));
      this.launch.onPlan?.(entries);
    } else if (kind === 'config_option_update') this.controls(update);
    else if (kind === 'current_model_update' && this.legacyModels && typeof update.currentModelId === 'string') {
      this.state.effectiveModel = update.currentModelId; this.checkChangedModel(); this.publish();
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      try { this.launch.onToolCall?.(toolDetail(update), kind === 'tool_call'); } catch { /* observers never break the session */ }
    }
    // Thoughts and anything else are not shown.
  }

  private permission(id: RpcId, params: Json): void {
    if (!this.turn || this.cancelTimer || params.sessionId !== this.sessionId || !Array.isArray(params.options) || params.options.length < 1 || params.options.length > 16) {
      this.reply(id, { outcome: { outcome: 'cancelled' } }); return;
    }
    const options = params.options.map(record);
    if (options.some(o => !o || !validString(o.optionId, 256) || !validString(o.name, 256) || !['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(String(o.kind))) || new Set(options.map(o => o?.optionId)).size !== options.length || this.permissions.size >= 8) {
      this.reply(id, { outcome: { outcome: 'cancelled' } }); return;
    }
    const token = randomUUID();
    const offered = options.map(o => ({ optionId: o!.optionId as string, name: o!.name as string, kind: o!.kind as string }));
    const timer = setTimeout(() => {
      this.permissions.delete(token); this.reply(id, { outcome: { outcome: 'cancelled' } }); this.touchTurn();
      this.launch.onPermissionGone?.(token, 'expired');
    }, this.deadlines.permission);
    this.permissions.set(token, { wireId: id, options: offered, timer });
    try { this.launch.onPermission?.(token, toolDetail(record(params.toolCall) ?? {}), offered.map(o => ({ ...o }))); }
    catch { this.dismiss(token); }
  }

  /** Without a timeout the caller owns the deadline (a prompt turn has its own watchdog). */
  private call(method: string, params: Json, timeout?: number): Promise<Json> {
    if (this.closed || this.pending.size >= MAX_PENDING) return Promise.reject(new Error('The agent connection is closed or busy.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeout === undefined ? undefined : setTimeout(() => this.fail(`The agent did not answer ${method} in time.`), timeout);
      this.pending.set(id, { resolve, reject, ...(timer ? { timer } : {}) });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  private write(message: Json): void {
    if (this.closed) return;
    try { if (this.child.stdin.writableLength > MAX_FRAME) throw new Error('Backpressure'); this.child.stdin.write(`${JSON.stringify(message)}\n`); }
    catch { this.fail('The agent\'s input stream failed.'); }
  }
  private reply(id: RpcId, result: Json): void { this.incomingIds.delete(id); this.write({ jsonrpc: '2.0', id, result }); }
  private settlePermissions(): void {
    for (const [token, permission] of this.permissions) {
      clearTimeout(permission.timer); this.reply(permission.wireId, { outcome: { outcome: 'cancelled' } });
      this.launch.onPermissionGone?.(token, 'settled');
    }
    this.permissions.clear();
  }
  private clearCancel(): void { if (this.cancelTimer) clearTimeout(this.cancelTimer); this.cancelTimer = undefined; }
  private watch(expire: () => void, after: number): ReturnType<typeof setTimeout> { const timer = setTimeout(expire, after); timer.unref?.(); return timer; }
  /** Any frame from the agent, or an answer to its permission request, is progress. */
  private touchTurn(): void { if (this.turn) this.turnIdleTimer?.refresh(); }
  private clearTurnWatch(): void { clearTimeout(this.turnIdleTimer); clearTimeout(this.turnTotalTimer); this.turnIdleTimer = this.turnTotalTimer = undefined; }
  private expireTurn(message: string, idle: boolean): void {
    if (this.closed || !this.turn || this.cancelTimer) return;
    // Waiting for the person's answer is not a stalled agent; that request has its own deadline.
    if (idle && this.permissions.size > 0) { this.turnIdleTimer?.refresh(); return; }
    this.clearTurnWatch();
    this.state.error = message; this.cancel(); this.publish();
  }
  private publish(): void { this.launch.onState(this.snapshot()); }
  private fail(message: string, kill = true): void {
    if (this.closed) return;
    this.settlePermissions(); this.closed = true; this.turn = false; this.clearCancel(); this.clearTurnWatch(); this.chunks = []; this.buffered = 0; this.incomingIds.clear();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(message)); } this.pending.clear();
    this.child.stdout.removeListener('data', this.onData); this.child.stderr.removeListener('data', this.onStderr);
    this.child.stdout.resume(); this.child.stderr.resume();
    this.state.phase = 'failed'; this.state.error = message; this.publish();
    if (kill) {
      this.armKill();
      try { this.child.stdin.end(); this.signal('SIGTERM'); } catch { /* already closed */ }
    }
  }
  private finishExit(): void {
    if (this.killTimer) clearTimeout(this.killTimer);
    if (this.groupCheckTimer) clearTimeout(this.groupCheckTimer);
    this.child.removeListener('exit', this.onProcessExit); this.child.removeListener('close', this.onProcessExit);
    void Promise.resolve().then(() => this.launch.onExit()).catch(() => undefined).finally(() => this.resolveStopped());
  }
  private armKill(): void {
    if (this.killTimer) return;
    this.killTimer = setTimeout(() => this.signal('SIGKILL'), 1_000); this.killTimer.unref?.();
  }
  /** Also used synchronously when the service itself exits. */
  signal(signal: NodeJS.Signals): void {
    try { if (this.processGroup) process.kill(-this.processGroup, signal); else this.child.kill(signal); } catch { /* already stopped */ }
  }
  private groupAlive(): boolean {
    try { process.kill(-this.processGroup!, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  }
}

export function assertPrompt(text: unknown): asserts text is string {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_PROMPT) throw new Error('A prompt has 1–65536 characters.');
}
function record(value: unknown): Json | undefined { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined; }
function toolKind(value: unknown): AcpToolKind | null { return (ACP_TOOL_KINDS as readonly unknown[]).includes(value) ? value as AcpToolKind : null; }
function locationsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, LIMITS.locations).map(item => record(item)?.path).filter((path): path is string => typeof path === 'string' && path.length > 0 && path.length <= LIMITS.pathChars && !path.includes('\0'));
}

/** A tool call (or the one a permission request is about), bounded: kind, rawInput, locations and edit diffs. */
export function toolDetail(call: Json): AcpToolDetail {
  let rawInput: unknown = null, rawInputTruncated = false, rawInputIncomplete = false;
  if (call.rawInput !== undefined) {
    let json: string | null = null;
    try { json = JSON.stringify(call.rawInput) ?? ''; } catch { /* not JSON: read the fields below */ }
    if (json !== null && Buffer.byteLength(json) <= LIMITS.rawInputBytes) rawInput = json ? JSON.parse(json) : null;
    else {
      const fields = targetFields(call.rawInput);
      rawInput = fields.rawInput; rawInputIncomplete = fields.incomplete; rawInputTruncated = true;
    }
  }
  const diffs: AcpToolDetail['diffs'] = [];
  let contentTruncated = false, total = 0;
  if (Array.isArray(call.content)) {
    for (const item of call.content.slice(0, 64)) {
      const entry = record(item);
      if (entry?.type !== 'diff' || typeof entry.path !== 'string' || typeof entry.newText !== 'string') continue;
      const room = LIMITS.contentChars - total;
      if (room <= 0) { contentTruncated = true; break; }
      const newText = entry.newText.slice(0, room);
      const oldText = typeof entry.oldText === 'string' ? entry.oldText.slice(0, LIMITS.contentChars) : null;
      if (newText.length < entry.newText.length || oldText !== null && oldText.length < (entry.oldText as string).length) contentTruncated = true;
      total += newText.length;
      diffs.push({ path: entry.path.slice(0, LIMITS.pathChars), oldText, newText });
    }
  }
  return {
    toolCallId: validString(call.toolCallId, 256) ? call.toolCallId : null,
    kind: toolKind(call.kind),
    title: validString(call.title, 256) ? call.title : null,
    status: validString(call.status, 32) ? call.status : null,
    rawInput, rawInputTruncated, rawInputIncomplete,
    locations: locationsOf(call.locations), diffs, contentTruncated
  };
}
/** The command and path fields of an input too large to keep whole; `incomplete` when one of them cannot be kept. */
function targetFields(input: unknown): { rawInput: Json | null; incomplete: boolean } {
  const source = record(input);
  if (!source) return { rawInput: null, incomplete: true };
  const kept: Json = {};
  let incomplete = false;
  const text = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length <= limit && !value.includes('\0');
  for (const key of COMMAND_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (text(value, LIMITS.commandChars) || Array.isArray(value) && value.length <= LIMITS.args && value.every(item => text(item, LIMITS.commandChars)) && value.join(' ').length <= LIMITS.commandChars) kept[key] = structuredClone(value);
    else incomplete = true;
  }
  if (source.args !== undefined) {
    const args = source.args;
    if (Array.isArray(args) && args.length <= LIMITS.args && args.every(item => text(item, LIMITS.commandChars)) && args.join(' ').length <= LIMITS.commandChars) kept.args = [...args];
    else incomplete = true;
  }
  for (const key of PATH_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (text(value, LIMITS.pathChars)) kept[key] = value; else incomplete = true;
  }
  return { rawInput: kept, incomplete };
}
function validString(value: unknown, limit: number): value is string { return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value); }
