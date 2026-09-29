// Masking of saved keys in what the conversation page sees. One left-to-right scan, the longest key first at each
// position, so a text streamed in chunks can be masked incrementally with exactly the result of masking it whole.

export const MASK = '••••';
/** Shorter values are not masked: they would hide ordinary words. */
const MIN_SECRET = 4;

const usable = (secrets: readonly string[]): string[] => [...new Set(secrets.filter(secret => secret.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);

/** Scans `text` from 0 and stops before the first position whose match could still depend on text after `end`. */
function scan(text: string, secrets: string[], end: number): { out: string; next: number } {
  let out = '', run = 0, i = 0;
  while (i < end) {
    const hit = secrets.find(secret => text.startsWith(secret, i));
    if (hit) { out += text.slice(run, i) + MASK; i += hit.length; run = i; } else i++;
  }
  return { out: out + text.slice(run, i), next: i };
}

/** Every occurrence of a secret replaced with the mask. */
export function maskText(text: string, secrets: readonly string[]): string {
  const keys = usable(secrets);
  return keys.length ? scan(text, keys, text.length).out : text;
}

/**
 * A streamed text, masked as it grows. A position is settled once the longest secret fits between it and the end of
 * what has arrived: whether a secret starts there cannot change with later chunks, and the scan resumes from the
 * same place either way. So `settled + maskText(tail)` always equals `maskText(everything so far)`; only the short
 * unsettled tail is scanned again on the next chunk. The text keeps its last `max` characters (a cut start shows …).
 */
export class MaskedText {
  private readonly secrets: string[];
  private readonly longest: number;
  private settled = '';
  private tail = '';
  private cut = false;
  private readonly max: number;

  constructor(secrets: readonly string[], max: number) {
    this.secrets = usable(secrets);
    this.max = max;
    this.longest = this.secrets[0]?.length ?? 0;
  }

  append(chunk: string): void {
    const raw = this.tail + chunk;
    if (!this.secrets.length) { this.settled += raw; this.tail = ''; }
    else {
      const { out, next } = scan(raw, this.secrets, Math.max(0, raw.length - this.longest + 1));
      this.settled += out; this.tail = raw.slice(next);
    }
    const over = this.settled.length + this.tail.length - this.max;
    if (over > 0) { this.settled = this.settled.slice(Math.min(over, this.settled.length)); this.cut = true; }
  }

  get text(): string { return `${this.cut ? '…' : ''}${this.settled}${maskText(this.tail, this.secrets)}`; }
}
