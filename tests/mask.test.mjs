// Masking of saved keys: whole texts, and streamed texts masked incrementally with the same result at any chunking.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MaskedText, maskText } from '../src/service/mask.ts';

test('every occurrence is masked, the longest key first; short values are left alone', () => {
  assert.equal(maskText('a sk-12345 b sk-12345', ['sk-12345']), 'a •••• b ••••');
  assert.equal(maskText('key sk-123456789', ['sk-1234', 'sk-123456789']), 'key ••••');
  assert.equal(maskText('abc', ['ab']), 'abc');
  assert.equal(maskText('plain', []), 'plain');
});

test('a streamed text masks exactly like the whole text, whatever the chunk borders', () => {
  let seed = 7;
  const random = n => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
  const secrets = ['sk-secret-ABCDEF', 'ABCD', 'sk-secret-AB'];
  const pieces = ['sk-secret-ABCDEF', 'sk-secret-AB', 'ABCD', 'sk-', 'secret', 'A', 'B', ' ', 'x', 'ABCDEF'];
  for (let round = 0; round < 300; round++) {
    let whole = '';
    for (let i = random(40); i >= 0; i--) whole += pieces[random(pieces.length)];
    const stream = new MaskedText(secrets, 1_000_000);
    for (let at = 0; at < whole.length;) { const size = 1 + random(7); stream.append(whole.slice(at, at + size)); at += size; assert.equal(stream.text, maskText(whole.slice(0, at), secrets)); }
  }
});

test('a streamed text keeps its last characters and shows the cut', () => {
  const stream = new MaskedText(['sk-12345'], 10);
  stream.append('0123456789');
  stream.append('abc');
  assert.equal(stream.text, '…3456789abc');
});
