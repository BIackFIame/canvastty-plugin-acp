// Base protection for ACP permission requests: CanvasTTY core's tier-1 deny rules (copied in src/safety), applied to
// what an ACP tool call asks for. It only ever denies; anything it cannot read is left to the person.
import { checkBaseProtection, type BaseVerdict } from '../safety/baseProtection.ts';
import { commandFromArgv } from '../safety/commandFacts.ts';
import type { AcpToolDetail } from './acpClient.ts';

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

/** The deny for one ACP permission request in folder `root`, or null (no opinion). */
export function checkAcpPermission(detail: AcpToolDetail, root: string, home?: string): BaseVerdict | null {
  const base = { root, ...(home ? { home } : {}) };
  const input = record(detail.rawInput);
  const cwd = typeof input?.cwd === 'string' ? input.cwd : null;
  if (detail.kind === 'execute') {
    const command = commandOf(detail);
    if (command) return checkBaseProtection({ ...base, toolName: 'Bash', toolInput: { command, ...(cwd ? { cwd } : {}) } });
    // Input that did not fit: the start of its command string, read from the cut JSON; it can only add a deny.
    const cut = detail.rawInputText ? /"(?:command|cmd)"\s*:\s*"((?:[^"\\]|\\.)*)/u.exec(detail.rawInputText)?.[1] : undefined;
    if (!cut) return null;
    let text = cut;
    try { text = JSON.parse(`"${cut.replace(/\\$/u, '')}"`) as string; } catch { /* a cut escape: use it as written */ }
    return checkBaseProtection({ ...base, toolName: 'Bash', toolInput: { command: text } });
  }
  const paths = new Set([...detail.locations, ...detail.diffs.map(diff => diff.path)]);
  for (const key of ['path', 'file_path', 'filePath', 'abs_path', 'destination', 'target']) if (typeof input?.[key] === 'string') paths.add(input[key] as string);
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
