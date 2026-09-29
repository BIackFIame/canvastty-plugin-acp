// What the service shows the conversation page. Plain data only: the page renders every string as text. Secrets
// never appear here (the service masks the saved keys in everything it sends).

export interface AgentView {
  id: string;
  name: string;
  /** Found on PATH (the absolute path), or null. The page offers only installed agents. */
  path: string | null;
  /** The variable an API key saved in this plugin is passed as; null when the agent takes no key from us. */
  keyEnv: string | null;
  /** A key is saved for this agent (the value itself never leaves the service). */
  hasKey: boolean;
}

export interface ModelOption { value: string; name: string }

export type Phase = 'starting' | 'idle' | 'running' | 'done' | 'failed' | 'closed';

export interface PlanEntry { content: string; status: string; priority: string }

export interface DiffView { path: string; oldText: string | null; newText: string; truncated: boolean }

export type Item =
  | { id: string; type: 'user'; text: string }
  | { id: string; type: 'agent'; text: string }
  | { id: string; type: 'plan'; entries: PlanEntry[] }
  | { id: string; type: 'tool'; toolCallId: string; title: string; kind: string; status: string; command: string | null; locations: string[]; diffs: DiffView[] }
  | { id: string; type: 'permission'; token: string; title: string; kind: string; command: string | null; locations: string[]; diffs: DiffView[];
      /** Only the once options are ever offered. */
      canAllow: boolean; canReject: boolean;
      state: 'pending' | 'allowed' | 'rejected' | 'blocked' | 'expired'; reason?: string }
  | { id: string; type: 'notice'; tone: 'info' | 'warn' | 'error'; text: string };

export interface SessionView {
  id: string;
  agentId: string;
  agentName: string;
  cwd: string;
  /** 'own' = the CLI's own sign-in (CanvasTTY never starts a login), 'key' = the API key saved in this plugin. */
  account: 'own' | 'key';
  /**
   * Whose permission settings the agent follows: always its own config. CanvasTTY's launch profiles (normal, auto…)
   * and its hooks do not reach an ACP agent; its permission requests come to this page after base protection.
   */
  profile: 'agent-config';
  phase: Phase;
  stopReason: string | null;
  error: string | null;
  models: ModelOption[];
  effectiveModel: string | null;
  /** What the person confirmed before prompting; prompts are refused until it matches the agent's current model. */
  confirmed: { model: string | null } | null;
  items: Item[];
  rev: number;
}

export interface ServiceState {
  agents: AgentView[];
  sessions: SessionView[];
  baseProtection: boolean;
}

/** The transcript length the service keeps and the page shows. */
export const MAX_ITEMS = 300;

/** Drops the oldest items past `max`, keeping permissions still waiting for an answer (at most a few per session). */
export function trimItems(items: Item[], max: number): void {
  let index = 0;
  while (items.length > max && index < items.length) {
    const item = items[index]!;
    if (item.type === 'permission' && item.state === 'pending') index++;
    else items.splice(index, 1);
  }
}

/** The event the service sends the page on every change of one session (coalesced). */
export interface SessionEvent { session: Omit<SessionView, 'items'>; items: Item[]; removed?: boolean }
