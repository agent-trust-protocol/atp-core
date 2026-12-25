/** The command itself: which check it picks, its flags and its exit codes (0, 1, 2). */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const vectors = join(__dirname, '..', '..', 'vectors');
const AUDIT = join(vectors, 'audit-evidence', 'accept.json');
const AUDIT_DROPPED = join(vectors, 'audit-evidence', 'reject-dropped-event.json');
const AUDIT_KEY = join(vectors, 'audit-evidence', 'pinned-attestation-key.json');
const MANDATE = join(vectors, 'accept-ml-dsa-87.json');
const MANDATE_WIDENED = join(vectors, 'reject-widened-hop-ml-dsa-87.json');
const MANDATE_KEY = join(vectors, 'pinned-attestation-key.json');
const CLOCK = ['--now', '2026-12-10T12:00:00.000Z', '--max-status-age-ms', '60000'];

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'atp-verify-export-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string) => { const path = join(dir, name); writeFileSync(path, text); return path; };

function run(...argv: string[]): { code: unknown; out: string; err: string } {
  const saved = { argv: process.argv, exitCode: process.exitCode };
  let out = '';
  let err = '';
  const stdout = jest.spyOn(process.stdout, 'write').mockImplementation((s) => { out += String(s); return true; });
  const stderr = jest.spyOn(process.stderr, 'write').mockImplementation((s) => { err += String(s); return true; });
  try {
    process.argv = ['node', 'cli.js', ...argv];
    jest.isolateModules(() => { require('../cli'); });
    return { code: process.exitCode, out, err };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    process.argv = saved.argv;
    process.exitCode = saved.exitCode;
  }
}
const verdict = (r: { out: string }) => JSON.parse(r.out).verdict;

describe('atp-verify-export', () => {
  it('picks the audit evidence check from the bundle type', () => {
    const r = run('--bundle', AUDIT, '--key', AUDIT_KEY, '--tenant', 'ten_evidence_fixture');
    expect([r.code, verdict(r)]).toEqual([0, 'ACCEPT']);
    expect(JSON.parse(r.out).established.laterEventsNotIncluded).toBe(3);
  });
  it('picks the mandate check from the bundle type', () => {
    const r = run('--bundle', MANDATE, '--key', MANDATE_KEY, ...CLOCK);
    expect([r.code, verdict(r)]).toEqual([0, 'ACCEPT']);
  });
  it.each([
    ['audit evidence with an event dropped', ['--bundle', AUDIT_DROPPED, '--key', AUDIT_KEY]],
    ['another workspace', ['--bundle', AUDIT, '--key', AUDIT_KEY, '--tenant', 'ten_other']],
    ['a key that did not sign it', ['--bundle', AUDIT, '--key', MANDATE_KEY]],
    ['a widened mandate', ['--bundle', MANDATE_WIDENED, '--key', MANDATE_KEY, ...CLOCK]],
  ])('exits 1 for %s', (_name, argv) => {
    const r = run(...argv);
    expect([r.code, verdict(r)]).toEqual([1, 'REJECT']);
  });
  it('trusts every --key given, in any order', () => {
    expect(run('--bundle', AUDIT, '--key', MANDATE_KEY, '--key', AUDIT_KEY).code).toBe(0);
    expect(run('--bundle', AUDIT, '--key', AUDIT_KEY, '--key', MANDATE_KEY).code).toBe(0);
  });
  it.each([
    ['no arguments', []],
    ['no key', ['--bundle', AUDIT]],
    ['a key flag without a value', ['--bundle', AUDIT, '--key', AUDIT_KEY, '--key']],
    ['a tenant flag without a value', ['--bundle', AUDIT, '--key', AUDIT_KEY, '--tenant']],
    ['a freshness flag on audit evidence', ['--bundle', AUDIT, '--key', AUDIT_KEY, '--max-status-age-ms', '1000']],
    ['a tenant flag on a mandate export', ['--bundle', MANDATE, '--key', MANDATE_KEY, '--tenant', 'ten_x']],
    ['a missing file', ['--bundle', '/nonexistent.json', '--key', AUDIT_KEY]],
  ])('exits 2 with a message and no verdict for %s', (_name, argv) => {
    const r = run(...argv);
    expect(r.code).toBe(2);
    expect(r.err).not.toBe('');
    expect(r.out).toBe('');
  });
  it.each(['null', '[]', '{}', '{"id":"atk_1","algorithm":"ML-DSA-87"}'])('exits 2 for the key file %s', (text) => {
    const r = run('--bundle', AUDIT, '--key', file('key.json', text));
    expect([r.code, r.out]).toEqual([2, '']);
  });
  it.each([
    ['audit evidence', AUDIT, AUDIT_KEY, '"anchorRef": null'],
    ['a mandate export', MANDATE, MANDATE_KEY, '"anchorRef": null'],
  ])('prints a rejection, not a stack trace, for %s holding 1e400', (_name, bundle, key, member) => {
    const text = readFileSync(bundle, 'utf8');
    expect(text).toContain(member);
    const r = run('--bundle', file('huge.json', text.replace(member, '"anchorRef": 1e400')), '--key', key);
    expect([r.code, verdict(r)]).toEqual([1, 'REJECT']);
  });
});
