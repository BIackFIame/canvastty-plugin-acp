// Base protection for ACP permission requests: CanvasTTY core's tier-1 deny rules (copied in src/safety), applied to
// what an ACP tool call asks for. It only ever denies; anything it cannot read is left to the person.
import { basename, dirname, isAbsolute } from 'node:path';
import { canvasTtyPrivateData, checkBaseProtection, type BaseVerdict } from '../safety/baseProtection.ts';
import { commandFromArgv, type PrivateData } from '../safety/commandFacts.ts';
import { PATH_KEYS, type AcpToolDetail } from './acpClient.ts';

/** A base-protection deny, or the deny for a request whose command or target could not be read in full. */
export type AcpVerdict = BaseVerdict | { rule: 'unreadable-input'; message: string };
const UNREADABLE: AcpVerdict = { rule: 'unreadable-input', message: 'CanvasTTY blocked this request: its command or target path is too large to check. Split the step into smaller commands or edits.' };
const CHECKED_KINDS = new Set(['execute', 'edit', 'move', 'delete']);

const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The shell command of an `execute` tool call, when its input names one (agents use command / cmd, string or argv). */
export function commandOf(detail: AcpToolDetail): string | null {
  const input = record(detail.rawInput);
  const candidate = input?.command ?? input?.cmd;
  if (typeof candidate === 'string') {
    const args = Array.isArray(input?.args) && input.args.every(arg => typeof arg === 'string') ? input.args as string[] : [];
    return args.length ? `${candidate} ${commandFromArgv(args)}` : candidate;
  }
  if (Array.isArray(candidate) && candidate.length && candidate.every(item => typeof item === 'string')) return commandFromArgv(candidate as string[]);
  return null;
}

/** Every path a tool call names: its locations, its diffs and the path fields of its input. */
export function targetsOf(detail: AcpToolDetail): string[] {
  const input = record(detail.rawInput);
  const paths = new Set([...detail.locations, ...detail.diffs.map(diff => diff.path)]);
  for (const key of PATH_KEYS) if (key !== 'cwd' && typeof input?.[key] === 'string') paths.add(input[key] as string);
  return [...paths];
}

/**
 * CanvasTTY's own private data (tokens, secret stores, account homes, sockets), as the core passes it to base
 * protection: the plugin's data folder is `<userData>/plugin-data/<pluginId>`. Anything else names no folder (the
 * socket folders are still known without it).
 */
export function acpPrivateData(dataDir: string | undefined): PrivateData | undefined {
  if (!dataDir || !isAbsolute(dataDir) || basename(dirname(dataDir)) !== 'plugin-data') return undefined;
  return canvasTtyPrivateData(dirname(dirname(dataDir)));
}

/** The deny for one ACP permission request in folder `root`, or null (no opinion). */
export function checkAcpPermission(detail: AcpToolDetail, root: string, home?: string, privateData?: PrivateData): AcpVerdict | null {
  const base = { root, ...(home ? { home } : {}), ...(privateData ? { privateData } : {}) };
  if (detail.rawInputIncomplete && detail.kind && CHECKED_KINDS.has(detail.kind)) return UNREADABLE;
  const input = record(detail.rawInput);
  const cwd = typeof input?.cwd === 'string' ? input.cwd : null;
  if (detail.kind === 'execute') {
    const command = commandOf(detail);
    return command ? checkBaseProtection({ ...base, toolName: 'Bash', toolInput: { command, ...(cwd ? { cwd } : {}) } }) : null;
  }
  const paths = targetsOf(detail);
  if (detail.kind === 'delete') {
    for (const path of paths) {
      const verdict = checkBaseProtection({ ...base, toolName: 'Bash', toolInput: { command: `rm -r -- ${quote(path)}` } });
      if (verdict) return verdict;
    }
    return null;
  }
  if (detail.kind === 'edit' || detail.kind === 'move') {
    for (const path of paths) {
      const verdict = checkBaseProtection({ ...base, toolName: 'Write', toolInput: { file_path: path } });
      if (verdict) return verdict;
    }
  }
  return null;
}

const quote = (value: string): string => `'${value.replace(/'/gu, `'\\''`)}'`;
