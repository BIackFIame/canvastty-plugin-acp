// ACP-capable agent CLIs and how each starts in ACP mode. Detection only looks for the executable on PATH: nothing is
// run to detect, nothing is installed, and no sign-in is started.
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export interface AgentSpec {
  id: string;
  name: string;
  /** Executable names, first found wins. */
  bins: string[];
  args: string[];
  /** The variable a key saved in this plugin is passed as; null: the CLI's own sign-in only. */
  keyEnv: string | null;
}

export const AGENTS: readonly AgentSpec[] = Object.freeze([
  { id: 'kimi', name: 'Kimi CLI', bins: ['kimi'], args: ['acp'], keyEnv: null },
  { id: 'cursor', name: 'Cursor Agent', bins: ['cursor-agent'], args: ['acp'], keyEnv: 'CURSOR_API_KEY' },
  { id: 'gemini', name: 'Gemini CLI', bins: ['gemini'], args: ['--experimental-acp'], keyEnv: 'GEMINI_API_KEY' },
  { id: 'qwen', name: 'Qwen Code', bins: ['qwen'], args: ['--experimental-acp'], keyEnv: null },
  { id: 'opencode', name: 'OpenCode', bins: ['opencode'], args: ['acp'], keyEnv: null },
  // Claude Code and Codex speak ACP only through their adapters; used only when the person installed one.
  { id: 'claude', name: 'Claude Code (ACP adapter)', bins: ['claude-agent-acp', 'claude-code-acp'], args: [], keyEnv: 'ANTHROPIC_API_KEY' },
  { id: 'codex', name: 'Codex (ACP adapter)', bins: ['codex-acp'], args: [], keyEnv: 'OPENAI_API_KEY' }
]);

export const CUSTOM_ID = 'custom';

function executable(path: string): boolean {
  try { return statSync(path).isFile() && (accessSync(path, constants.X_OK), true); } catch { return false; }
}

/** The first `bins` entry found on PATH, as an absolute path. */
export function findOnPath(bins: readonly string[], path = process.env.PATH ?? ''): string | null {
  for (const bin of bins) for (const dir of path.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, bin);
    if (executable(candidate)) return candidate;
  }
  return null;
}

/**
 * The person's own ACP command ("Other"): an absolute path to an executable, then arguments separated by spaces
 * (no shell, no quoting, no variables).
 */
export function parseCustomCommand(text: unknown): { command: string; args: string[] } {
  if (typeof text !== 'string' || text.length > 2_000 || /[\u0000-\u001f]/u.test(text)) throw new Error('Enter the full path of an ACP agent command.');
  const [command, ...args] = text.trim().split(/ +/u);
  if (!command || !isAbsolute(command) || !executable(command)) throw new Error('The command must be the full path of an executable file.');
  if (args.length > 32) throw new Error('At most 32 arguments.');
  return { command, args };
}
