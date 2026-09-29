// ACP conversations for the canvas page: one AcpClient per conversation, a bounded transcript per conversation, and
// the rules around it — the person confirms agent, account and model before any prompt; permission requests are
// answered allow once / reject once only; base protection (core's tier-1 deny rules) answers first.
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { Host } from '../rpc.ts';
import { MAX_ITEMS, trimItems, type AgentView, type DiffView, type Item, type ServiceState, type SessionView } from '../shared/view.ts';
import { AcpClient, type AcpOptions, type AcpPermissionOption, type AcpToolDetail } from './acpClient.ts';
import { AGENTS, CUSTOM_ID, findOnPath, parseCustomCommand } from './agents.ts';
import { MaskedText, maskText } from './mask.ts';
import { acpPrivateData, checkAcpPermission, commandOf, targetsOf } from './tier1.ts';

const MAX_SESSIONS = 8;
const MAX_AGENT_TEXT = 100_000;
const FLUSH_MS = 40;
const KEY_PREFIX = 'key.';

interface Entry {
  view: SessionView;
  client: AcpClient | null;
  secrets: string[];
  permissions: Map<string, { itemId: string; options: AcpPermissionOption[] }>;
  tools: Map<string, string>;
  planItemId: string | null;
  /** The agent answer being streamed into the last item, masked as it grows. */
  answer: { itemId: string; text: MaskedText } | null;
  dirty: Set<string>;
  flush: ReturnType<typeof setTimeout> | null;
  closing: boolean;
}

export interface ServiceOptions {
  host: Host;
  acp?: AcpOptions;
  /** For tests: PATH to detect agents on and HOME for base protection. */
  path?: string;
  home?: string;
  /** The plugin's data folder from canvastty.initialize: `<userData>/plugin-data/<id>` names CanvasTTY's private data. */
  dataDir?: string;
}

export class AcpService {
  private readonly host: Host;
  private readonly options: ServiceOptions;
  private readonly sessions = new Map<string, Entry>();
  private baseProtection = true;
  private loaded: Promise<void>;
  /** Starts past the session limit check that have not added their conversation yet. */
  private starting = 0;

  private readonly privateData;

  constructor(options: ServiceOptions) {
    this.options = options;
    this.privateData = acpPrivateData(options.dataDir);
    this.host = options.host;
    this.loaded = this.host.callHost('storage.get', { key: 'baseProtection' })
      .then(value => { if (value === false) this.baseProtection = false; }, () => undefined);
  }

  async state(): Promise<ServiceState> {
    await this.loaded;
    const agents: AgentView[] = [];
    for (const spec of AGENTS) {
      const path = findOnPath(spec.bins, this.options.path);
      agents.push({ id: spec.id, name: spec.name, path, keyEnv: spec.keyEnv, hasKey: spec.keyEnv && path ? (await this.secret(spec.id)) !== null : false });
    }
    return { agents, baseProtection: this.baseProtection, sessions: [...this.sessions.values()].map(entry => structuredClone(entry.view)) };
  }

  async setBaseProtection(on: unknown): Promise<{ baseProtection: boolean }> {
    if (typeof on !== 'boolean') throw new Error('on must be true or false.');
    await this.host.callHost('storage.set', { key: 'baseProtection', value: on });
    this.baseProtection = on;
    return { baseProtection: on };
  }

  session(id: unknown): SessionView { return structuredClone(this.entry(id).view); }

  async start(params: Record<string, unknown>): Promise<{ sessionId: string }> {
    await this.loaded;
    // A start holds its place from here across its own awaits; a closing conversation counts until its agent stopped.
    if (this.sessions.size + this.starting >= MAX_SESSIONS) throw new Error(`At most ${MAX_SESSIONS} conversations at once; close one first.`);
    this.starting++;
    try { return await this.open(params); } finally { this.starting--; }
  }

  private async open(params: Record<string, unknown>): Promise<{ sessionId: string }> {
    const agentId = String(params.agentId ?? '');
    const account = params.account === 'key' ? 'key' : 'own';
    const cwd = folder(params.cwd);
    let command: string, args: string[], name: string, keyEnv: string | null = null;
    if (agentId === CUSTOM_ID) {
      ({ command, args } = parseCustomCommand(params.command));
      name = `ACP: ${command.split('/').pop()}`;
      if (account === 'key') throw new Error('Your own command runs with its own sign-in; no saved key is passed.');
    } else {
      const spec = AGENTS.find(agent => agent.id === agentId);
      if (!spec) throw new Error('Unknown agent.');
      const found = findOnPath(spec.bins, this.options.path);
      if (!found) throw new Error(`${spec.name} is not installed (not found on PATH). CanvasTTY never installs agents.`);
      command = found; args = [...spec.args]; name = spec.name; keyEnv = spec.keyEnv;
      if (account === 'key' && !keyEnv) throw new Error(`${spec.name} takes no key from CanvasTTY; use its own sign-in.`);
    }
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (typeof value === 'string') environment[key] = value;
    const secrets: string[] = [];
    if (account === 'key' && keyEnv) {
      const key = await this.secret(agentId);
      if (!key) throw new Error(`No key saved for ${name}. Save one under Keys first.`);
      environment[keyEnv] = key; secrets.push(key);
    } else if (keyEnv) delete environment[keyEnv];
    const id = randomUUID();
    const entry: Entry = {
      view: { id, agentId, agentName: name, cwd, account, profile: 'agent-config', phase: 'starting', stopReason: null, error: null, models: [], effectiveModel: null, confirmed: null, items: [], rev: 0 },
      client: null, secrets, permissions: new Map(), tools: new Map(), planItemId: null, answer: null, dirty: new Set(), flush: null, closing: false
    };
    this.sessions.set(id, entry);
    try {
      entry.client = new AcpClient({
        command, args, cwd, environment, agentId,
        onState: state => {
          const view = entry.view;
          view.phase = entry.closing ? 'closed' : state.phase;
          view.stopReason = state.stopReason ?? null;
          view.error = state.error ? this.mask(entry, state.error) : null;
          view.models = state.models.map(model => ({ value: model.value, name: this.mask(entry, model.name) }));
          view.effectiveModel = state.effectiveModel ?? null;
          // Some agents end a turn that failed at their provider with end_turn and nothing else: say so.
          if (state.phase === 'done' && state.stopReason === 'end_turn' && view.items.at(-1)?.type === 'user') {
            this.push(entry, { id: randomUUID(), type: 'notice', tone: 'warn', text: 'The agent ended its turn without an answer. Check its own sign-in, model access or logs.' });
          }
          // A model the person did not confirm needs a new confirmation before the next prompt.
          if (view.confirmed && view.confirmed.model !== view.effectiveModel) {
            view.confirmed = null;
            this.push(entry, { id: randomUUID(), type: 'notice', tone: 'warn', text: 'The agent\'s model changed. Confirm the model again before the next prompt.' });
          }
          this.touch(entry);
        },
        onText: text => this.appendAgentText(entry, text),
        onPlan: entries => {
          const item: Item = { id: entry.planItemId ?? randomUUID(), type: 'plan', entries: entries.map(e => ({ ...e, content: this.mask(entry, e.content) })) };
          if (entry.planItemId) this.replace(entry, item); else { entry.planItemId = item.id; this.push(entry, item); }
        },
        onToolCall: (detail, created) => this.toolCall(entry, detail, created),
        onPermission: (token, detail, options) => this.permission(entry, token, detail, options),
        onPermissionGone: token => {
          const known = entry.permissions.get(token);
          if (!known) return;
          entry.permissions.delete(token);
          this.update(entry, known.itemId, item => { if (item.type === 'permission' && item.state === 'pending') item.state = 'expired'; });
        },
        checkModel: value => {
          if (!entry.view.confirmed) throw new Error('Confirm the agent, account and model before the first prompt.');
          if (entry.view.confirmed.model !== (value ?? null)) throw new Error('The agent\'s model changed; confirm it again.');
        },
        onExit: () => { if (!entry.closing) this.touch(entry); }
      }, this.options.acp);
    } catch (error) {
      this.sessions.delete(id);
      throw error;
    }
    this.touch(entry);
    return { sessionId: id };
  }

  confirm(params: Record<string, unknown>): SessionView {
    const entry = this.entry(params.sessionId);
    const view = entry.view;
    if (view.phase === 'starting' || view.phase === 'failed' || view.phase === 'closed') throw new Error('The agent is not ready.');
    const model = typeof params.model === 'string' ? params.model : null;
    if (model !== view.effectiveModel) throw new Error('That is not the model the agent reports; choose it first.');
    view.confirmed = { model };
    this.touch(entry);
    return structuredClone(view);
  }

  async setModel(params: Record<string, unknown>): Promise<SessionView> {
    const entry = this.entry(params.sessionId);
    if (typeof params.value !== 'string') throw new Error('Choose a model.');
    entry.view.confirmed = null;
    this.touch(entry);
    await this.client(entry).setModel(params.value);
    return structuredClone(entry.view);
  }

  prompt(params: Record<string, unknown>): { ok: true } {
    const entry = this.entry(params.sessionId);
    const text = params.text;
    this.client(entry).send(text as string);
    entry.planItemId = null;
    // The whole prompt, as sent (send() bounds it).
    this.push(entry, { id: randomUUID(), type: 'user', text: this.mask(entry, text as string) });
    return { ok: true };
  }

  answer(params: Record<string, unknown>): { ok: true } {
    const entry = this.entry(params.sessionId);
    const token = String(params.token ?? '');
    const known = entry.permissions.get(token);
    if (!known) throw new Error('This permission request is no longer waiting.');
    const kind = params.choice === 'allow' ? 'allow_once' : params.choice === 'reject' ? 'reject_once' : null;
    const option = kind ? known.options.find(o => o.kind === kind) : undefined;
    if (!kind || !option) throw new Error('Only allow once or reject once.');
    this.client(entry).decide(token, option.optionId, kind);
    entry.permissions.delete(token);
    this.update(entry, known.itemId, item => { if (item.type === 'permission') item.state = kind === 'allow_once' ? 'allowed' : 'rejected'; });
    return { ok: true };
  }

  cancel(params: Record<string, unknown>): { ok: true } {
    const entry = this.entry(params.sessionId);
    this.client(entry).cancel();
    this.push(entry, { id: randomUUID(), type: 'notice', tone: 'info', text: 'Cancel requested.' });
    return { ok: true };
  }

  async close(params: Record<string, unknown>): Promise<{ ok: true }> {
    const entry = this.entry(params.sessionId);
    entry.closing = true;
    if (entry.client) { entry.client.dispose(); await entry.client.stopped; }
    if (entry.flush) clearTimeout(entry.flush);
    if (this.sessions.delete(entry.view.id)) this.host.emit('session', { session: { ...meta(entry.view), phase: 'closed' }, items: [], removed: true });
    return { ok: true };
  }

  /** Synchronous last resort when the service exits: every agent's process group gets SIGTERM. */
  killAll(): void { for (const entry of this.sessions.values()) entry.client?.signal('SIGTERM'); }

  private permission(entry: Entry, token: string, detail: AcpToolDetail, options: AcpPermissionOption[]): void {
    const allow = options.find(o => o.kind === 'allow_once');
    const reject = options.find(o => o.kind === 'reject_once');
    const shown = this.shownTool(entry, detail);
    const item: Extract<Item, { type: 'permission' }> = {
      id: randomUUID(), type: 'permission', token, title: shown.title, kind: shown.kind, command: shown.command, locations: shown.locations, diffs: shown.diffs,
      canAllow: !!allow, canReject: !!reject, state: 'pending'
    };
    const verdict = this.baseProtection ? checkAcpPermission(detail, entry.view.cwd, this.options.home ?? homedir(), this.privateData) : null;
    const client = this.client(entry);
    if (verdict) {
      if (reject) client.decide(token, reject.optionId, 'reject_once'); else client.dismiss(token);
      this.push(entry, { ...item, canAllow: false, canReject: false, state: 'blocked', reason: verdict.message });
      return;
    }
    if (!allow && !reject) {
      client.dismiss(token);
      this.push(entry, { ...item, state: 'rejected', reason: 'The agent offered only "always" answers; CanvasTTY answers once only, so nothing was allowed.' });
      return;
    }
    entry.permissions.set(token, { itemId: item.id, options });
    this.push(entry, item);
  }

  private toolCall(entry: Entry, detail: AcpToolDetail, created: boolean): void {
    const shown = this.shownTool(entry, detail);
    const known = detail.toolCallId ? entry.tools.get(detail.toolCallId) : undefined;
    if (known && entry.view.items.some(item => item.id === known)) {
      this.update(entry, known, item => {
        if (item.type !== 'tool') return;
        if (detail.title) item.title = shown.title;
        if (detail.kind) item.kind = shown.kind;
        if (detail.status) item.status = detail.status;
        if (shown.command) item.command = shown.command;
        if (shown.locations.length) item.locations = shown.locations;
        if (shown.diffs.length) item.diffs = shown.diffs;
      });
      return;
    }
    if (!created && !detail.title) return;
    const id = randomUUID();
    if (detail.toolCallId) entry.tools.set(detail.toolCallId, id);
    if (entry.tools.size > 512) entry.tools.delete(entry.tools.keys().next().value!);
    this.push(entry, { id, type: 'tool', toolCallId: detail.toolCallId ?? id, title: shown.title, kind: shown.kind, status: detail.status ?? 'pending', command: shown.command, locations: shown.locations, diffs: shown.diffs });
  }

  private shownTool(entry: Entry, detail: AcpToolDetail): { title: string; kind: string; command: string | null; locations: string[]; diffs: DiffView[] } {
    const command = detail.kind === 'execute' ? commandOf(detail) : null;
    return {
      title: this.mask(entry, detail.title ?? 'Tool call'),
      kind: detail.kind ?? 'other',
      command: command ? this.mask(entry, command.slice(0, 2_000)) : null,
      locations: targetsOf(detail).slice(0, 8).map(path => this.mask(entry, path)),
      diffs: detail.diffs.slice(0, 8).map(diff => ({ path: this.mask(entry, diff.path), oldText: diff.oldText === null ? null : this.mask(entry, diff.oldText), newText: this.mask(entry, diff.newText), truncated: detail.contentTruncated }))
    };
  }

  private appendAgentText(entry: Entry, text: string): void {
    const last = entry.view.items.at(-1);
    if (last?.type === 'agent' && entry.answer?.itemId === last.id) {
      entry.answer.text.append(text);
      last.text = entry.answer.text.text;
      this.touch(entry, last.id);
      return;
    }
    const answer = { itemId: randomUUID(), text: new MaskedText(entry.secrets, MAX_AGENT_TEXT) };
    answer.text.append(text);
    entry.answer = answer;
    this.push(entry, { id: answer.itemId, type: 'agent', text: answer.text.text });
  }

  /** Adds an item; past the limit the oldest go, except permissions still waiting for an answer. */
  private push(entry: Entry, item: Item): void {
    entry.view.items.push(item);
    trimItems(entry.view.items, MAX_ITEMS);
    this.touch(entry, item.id);
  }
  private replace(entry: Entry, item: Item): void {
    const index = entry.view.items.findIndex(existing => existing.id === item.id);
    if (index < 0) { this.push(entry, item); return; }
    entry.view.items[index] = item; this.touch(entry, item.id);
  }
  private update(entry: Entry, itemId: string, change: (item: Item) => void): void {
    const item = entry.view.items.find(existing => existing.id === itemId);
    if (!item) return;
    change(item); this.touch(entry, itemId);
  }

  /** Coalesces changes into one event per session every FLUSH_MS: the session's fields and the items that changed. */
  private touch(entry: Entry, itemId?: string): void {
    if (itemId) entry.dirty.add(itemId);
    if (entry.flush) return;
    entry.flush = setTimeout(() => {
      entry.flush = null;
      entry.view.rev++;
      const items = entry.view.items.filter(item => entry.dirty.has(item.id));
      entry.dirty.clear();
      this.host.emit('session', { session: meta(entry.view), items: structuredClone(items) });
    }, FLUSH_MS);
  }

  private mask(entry: Entry, text: string): string { return maskText(text, entry.secrets); }

  /** The saved key of an agent, or null (also when the OS cannot decrypt plugin secrets). CanvasTTY masks it. */
  private async secret(agentId: string): Promise<string | null> {
    try {
      const value = await this.host.callHost('secrets.get', { key: `${KEY_PREFIX}${agentId}` });
      return typeof value === 'string' && value ? value : null;
    } catch { return null; }
  }

  private entry(id: unknown): Entry {
    const entry = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!entry) throw new Error('No such conversation.');
    return entry;
  }
  private client(entry: Entry): AcpClient {
    if (!entry.client || entry.closing) throw new Error('This conversation is closed.');
    return entry.client;
  }
}

function meta(view: SessionView): Omit<SessionView, 'items'> {
  const { items: _items, ...rest } = view;
  return structuredClone(rest);
}

function folder(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value) || value.length > 4_096) throw new Error('Enter the full path of the project folder.');
  let real: string;
  try { real = realpathSync(value); } catch { throw new Error('That folder does not exist.'); }
  if (!statSync(real).isDirectory()) throw new Error('That path is not a folder.');
  return real;
}
