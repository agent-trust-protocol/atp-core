/** Any value, anywhere in a bundle, gives a verdict. A verifier that throws has not answered. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyAuditEvidenceExport } from '../audit-evidence';
import { type PinnedKey, verifyMandateAuthorityExport } from '../verify';

const load = (name: string) => readFileSync(join(__dirname, '..', '..', 'vectors', name), 'utf8');
type Path = string[];
function paths(value: unknown, at: Path = []): Path[] {
  const inner = value !== null && typeof value === 'object'
    ? Object.entries(value).flatMap(([k, v]) => paths(v, [...at, k]))
    : [];
  return at.length === 0 ? inner : [at, ...inner];
}
/** A copy of `value` with the member at `path` replaced. */
function withReplaced(value: unknown, path: Path, next: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return next;
  if (Array.isArray(value)) return value.map((v, i) => (String(i) === head ? withReplaced(v, rest, next) : v));
  return Object.fromEntries(
    Object.entries(value as object).map(([k, v]) => [k, k === head ? withReplaced(v, rest, next) : v]),
  );
}
/** JSON.parse returns Infinity for 1e400, and canonical JSON has no form for it: always a rejection. */
const UNREPRESENTABLE: unknown[] = [Infinity, [Infinity], { a: -Infinity }];
/** Wrong but representable. The verdict depends on the field; only an exception is wrong here. */
const WRONG_TYPE: unknown[] = [null, { toString: null }, []];

const kinds: [string, string, string, (b: unknown, k: PinnedKey) => { verdict: string }][] = [
  ['audit evidence', 'audit-evidence/accept.json', 'audit-evidence/pinned-attestation-key.json',
    (b, k) => verifyAuditEvidenceExport(b, { trustedAttestationKeys: [k] })],
  ['mandate export', 'accept-ml-dsa-87.json', 'pinned-attestation-key.json',
    (b, k) => verifyMandateAuthorityExport(b, { trustedAttestationKeys: [k], maxStatusAgeMs: 60_000, nowMs: Date.parse('2026-12-10T12:00:00.000Z') })],
];

describe.each(kinds)('%s', (_name, bundleFile, keyFile, verify) => {
  const text = load(bundleFile);
  const key = JSON.parse(load(keyFile)) as PinnedKey;
  it('accepts the untouched bundle', () => {
    expect(verify(JSON.parse(text), key).verdict).toBe('ACCEPT');
  });
  it('rejects unrepresentable numbers and never throws, whichever member is replaced', () => {
    const wrong: string[] = [];
    const original: unknown = JSON.parse(text);
    for (const path of paths(original)) {
      for (const value of [...UNREPRESENTABLE, ...WRONG_TYPE]) {
        const { verdict } = verify(withReplaced(original, path, value), key);
        if (UNREPRESENTABLE.includes(value) && verdict !== 'REJECT') wrong.push(path.join('.'));
      }
    }
    expect(wrong).toEqual([]);
  }, 60_000);
  it('rejects nesting too deep to canonicalize', () => {
    const bundle = JSON.parse(text);
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i += 1) deep = [deep];
    bundle.events[0].batchId = deep;
    expect(verify(bundle, key).verdict).toBe('REJECT');
  });
});
