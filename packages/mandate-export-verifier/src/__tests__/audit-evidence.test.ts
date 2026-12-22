/**
 * EXPERIMENTAL verifier for atp.audit-evidence-export.v1.
 *
 * Fixtures are built here with real ML-DSA keys, independently of ATP Studio. Each attack below is
 * something the holder of a genuine bundle could try without the attestation key.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyAuditEvidenceExport } from '../audit-evidence';
import { jcsCanonicalize } from '../jcs';
import { buildTree } from '../merkle';
import type { Algorithm, PinnedKey } from '../verify';

type Json = Record<string, any>;
const SCHEMES = { 'ML-DSA-65': ml_dsa65, 'ML-DSA-87': ml_dsa87 } as const;
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const utf8 = (s: string) => new TextEncoder().encode(s);
const ulid = (prefix: string, n: number) => `${prefix}_${'0'.repeat(24)}${String(n).padStart(2, '0')}`;
const TENANT = 'ten_evidence_fixture';
const AT = '2026-12-21T12:00:00.000Z';

function signer(label: string, id: string, alg: Algorithm) {
  const kp = SCHEMES[alg].keygen(sha256(utf8(`SYNTHETIC atp-core evidence ${label}`)));
  const pinned: PinnedKey = { id, algorithm: alg, publicKey: b64u(kp.publicKey) };
  const attest = (statement: Json) => ({
    statement,
    algorithm: alg,
    signature: b64u(SCHEMES[alg].sign(utf8(jcsCanonicalize(statement)), kp.secretKey)),
  });
  return { id, pinned, attest };
}
type Signer = ReturnType<typeof signer>;
const current = signer('current', ulid('atk', 1), 'ML-DSA-87');
const retired = signer('retired', ulid('atk', 2), 'ML-DSA-65');

/** A chain of `sizes` batches; the bundle covers from..to. */
function build(
  options: { sizes?: number[]; from?: number; to?: number; head?: number; tenant?: string; batchSigners?: Signer[]; edit?: (bodies: Json[]) => void } = {},
): Json {
  const sizes = options.sizes ?? [5, 3];
  const tenantId = options.tenant ?? TENANT;
  const total = sizes.reduce((a, b) => a + b, 0);
  const from = options.from ?? 1;
  const to = options.to ?? total;
  const bodies: Json[] = Array.from({ length: total }, (_, i) => ({
    action: 'crm.contact.read', actionKind: 'tool', actorDid: 'did:atp:agt_fixture',
    decision: i === 3 ? 'DENY' : 'ALLOW', occurredAt: AT, result: i === 3 ? 'DENY' : 'ALLOW', n: i + 1,
  }));
  options.edit?.(bodies);
  let prev: Uint8Array = new Uint8Array(32);
  const chain = bodies.map((body, i) => {
    const canonical = jcsCanonicalize(body);
    const hash = sha256(new Uint8Array([...utf8(canonical), ...prev]));
    const link = { id: ulid('evt', i + 1), seq: i + 1, canonical, prevHash: hex(prev), hash: hex(hash) };
    prev = hash;
    return link;
  });
  const events: Json[] = [];
  const batchAttestations: Json[] = [];
  let start = 1;
  sizes.forEach((size, b) => {
    const members = chain.slice(start - 1, start - 1 + size);
    const tree = buildTree(members.map((m) => Buffer.from(m.hash, 'hex')));
    const batchId = ulid('anc', b + 1);
    const end = start + size - 1;
    if (end >= from && start <= to) {
      const by = options.batchSigners?.[b] ?? current;
      batchAttestations.push(by.attest({
        type: 'atp.audit-batch-root-statement.v1', tenantId, batchId, fromSeq: start, toSeq: end,
        leafCount: size, merkleProfile: 'atp-merkle-sha256-v1', merkleRoot: hex(tree.root),
        anchorDriver: 'local', anchorRef: null, anchoredAt: AT, signedAt: AT, attestationKeyId: by.id,
      }));
      members.forEach((m, i) => {
        if (m.seq < from || m.seq > to) return;
        events.push({ ...m, batchId, path: (tree.paths[i] ?? []).map((s) => ({ side: s.side, hash: hex(s.hash) })) });
      });
    }
    start += size;
  });
  return {
    type: 'atp.audit-evidence-export.v1',
    coverage: current.attest({
      type: 'atp.audit-export-statement.v1', tenantId, fromSeq: from, toSeq: to, eventCount: to - from + 1,
      firstPrevHash: events[0]!['prevHash'], lastHash: events[events.length - 1]!['hash'],
      chainHeadSeq: options.head ?? total, exportedAt: AT, attestationKeyId: current.id,
    }),
    events,
    batchAttestations,
  };
}
const verify = (bundle: unknown, options: { keys?: PinnedKey[]; tenant?: string } = {}) =>
  verifyAuditEvidenceExport(bundle, {
    trustedAttestationKeys: options.keys ?? [current.pinned],
    ...(options.tenant === undefined ? {} : { expectedTenantId: options.tenant }),
  });
const codes = (bundle: unknown, options?: Parameters<typeof verify>[1]) => {
  const result = verify(bundle, options);
  expect(result.verdict).toBe('REJECT');
  expect(result.established).toBeUndefined();
  return result.failures.map((f) => f.code);
};

describe('audit evidence: accepted', () => {
  it('accepts a whole chain and reports what it covers and what it leaves out', () => {
    const result = verify(build({ head: 11 }), { tenant: TENANT });
    expect(result.failures).toEqual([]);
    expect(result.verdict).toBe('ACCEPT');
    expect(result.established).toMatchObject({
      tenantId: TENANT, fromSeq: 1, toSeq: 8, eventCount: 8, startsAtFirstEvent: true,
      chainHeadSeq: 11, laterEventsNotIncluded: 3, exportedAt: AT, anchorDrivers: ['local'],
      attestationKeyIds: [current.id],
    });
  });
  it.each([[1, 1], [2, 7], [5, 6], [6, 8], [8, 8]])('accepts the range %i..%i', (from, to) => {
    expect(verify(build({ from, to })).failures).toEqual([]);
  });
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 13])('accepts a batch of %i events', (size) => {
    expect(verify(build({ sizes: [size] })).failures).toEqual([]);
  });
  it('accepts adjoining bundles whose end and start hashes match', () => {
    const a = verify(build({ to: 4 })).established;
    const b = verify(build({ from: 5 })).established;
    expect(a?.lastHash).toBe(b?.firstPrevHash);
  });
  it('accepts a batch signed by an older key only when that key is pinned too', () => {
    const bundle = build({ batchSigners: [retired, current] });
    expect(verify(bundle, { keys: [current.pinned, retired.pinned] }).verdict).toBe('ACCEPT');
    expect(codes(bundle)).toContain('batch_root');
  });
});

describe('audit evidence: what a holder might try', () => {
  it('changing an event', () => {
    const b = build();
    b['events'][3].canonical = b['events'][3].canonical.replaceAll('DENY', 'ALLOW');
    expect(codes(b)).toContain('event_hash');
  });
  it('changing an event and recomputing every hash after it', () => {
    const forged = build({ edit: (x) => { x[3]!['result'] = 'ALLOW'; x[3]!['decision'] = 'ALLOW'; } });
    const real = build();
    const c = codes({ ...real, events: forged['events'] });
    expect(c).toContain('event_inclusion');
    expect(c).toContain('coverage_hashes');
  });
  it('dropping an event from the middle', () => {
    const b = build();
    b['events'].splice(3, 1);
    expect(codes(b)).toEqual(expect.arrayContaining(['event_sequence', 'coverage_count']));
  });
  it('dropping an event and renumbering the rest', () => {
    const b = build({ sizes: [8] });
    b['events'].splice(3, 1);
    b['events'].forEach((e: Json, i: number) => { e['seq'] = i + 1; });
    expect(codes(b)).toEqual(expect.arrayContaining(['event_link', 'event_position', 'coverage_count']));
  });
  it.each([['first', 0], ['last', 7]])('dropping the %s event', (_name, index) => {
    const b = build();
    b['events'].splice(index as number, 1);
    expect(codes(b)).toContain('coverage_count');
  });
  it('dropping the newest events and shrinking the coverage statement to match', () => {
    const b = build();
    b['events'].pop();
    Object.assign(b['coverage'].statement, { toSeq: 7, eventCount: 7, lastHash: b['events'][6].hash });
    expect(codes(b)).toContain('coverage_signature');
  });
  it('claiming nothing came later', () => {
    const b = build({ head: 11 });
    b['coverage'].statement.chainHeadSeq = 8;
    expect(codes(b)).toContain('coverage_signature');
  });
  it('swapping two events', () => {
    const b = build();
    [b['events'][1], b['events'][2]] = [b['events'][2], b['events'][1]];
    expect(codes(b)).toContain('event_sequence');
  });
  it('relabelling two events with each other’s numbers', () => {
    const b = build();
    [b['events'][1], b['events'][2]] = [{ ...b['events'][2], seq: 2 }, { ...b['events'][1], seq: 3 }];
    expect(codes(b)).toEqual(expect.arrayContaining(['event_position', 'event_link']));
  });
  it('passing off another workspace’s genuine bundle', () => {
    const other = build({ tenant: 'ten_someone_else' });
    expect(verify(other).verdict).toBe('ACCEPT');
    expect(codes(other, { tenant: TENANT })).toContain('tenant');
  });
  it('mixing in another workspace’s batch', () => {
    const b = build();
    b['batchAttestations'][1] = build({ tenant: 'ten_someone_else' })['batchAttestations'][1];
    expect(codes(b)).toContain('batch_root');
  });
  it('signing with a key that is not pinned', () => {
    expect(codes(build(), { keys: [retired.pinned] })).toContain('attestation_key_untrusted');
    expect(codes(build(), { keys: [] })).toContain('attestation_key_untrusted');
    const impostor = signer('impostor', current.id, 'ML-DSA-87');
    expect(codes(build(), { keys: [impostor.pinned] })).toContain('coverage_signature');
  });
  it('naming a weaker parameter set than the pinned key', () => {
    const b = build();
    b['coverage'].algorithm = 'ML-DSA-65';
    expect(codes(b)).toContain('coverage_signature');
  });
  it('adding an unused or repeated batch', () => {
    const b = build({ to: 5 });
    expect(codes({ ...b, batchAttestations: build()['batchAttestations'] })).toContain('batch_unused');
    expect(codes({ ...b, batchAttestations: [...b['batchAttestations'], ...b['batchAttestations']] })).toContain('batch_root');
  });
});

describe('audit evidence: malformed input is a rejection, never a crash', () => {
  const cases: [string, (b: Json) => unknown][] = [
    ['null', () => null],
    ['another type', (b) => ({ ...b, type: 'atp.mandate-authority-export.v1' })],
    ['an extra member', (b) => ({ ...b, note: 'verified' })],
    ['events not a list', (b) => ({ ...b, events: {} })],
    ['no events', (b) => ({ ...b, events: [] })],
    ['a null event', (b) => ({ ...b, events: [null] })],
    ['a null batch', (b) => ({ ...b, batchAttestations: [null] })],
    ['no coverage', (b) => ({ ...b, coverage: null })],
    ['an event path that is not a list', (b) => { b['events'][0].path = 'x'; return b; }],
    ['a path step with an unknown side', (b) => { b['events'][0].path[0].side = 'up'; return b; }],
    ['a fractional number', (b) => { b['events'][0].seq = 1.5; return b; }],
    ['an unhashable string', (b) => { b['coverage'].statement.tenantId = { a: undefined }; return b; }],
  ];
  it.each(cases)('%s', (_name, change) => {
    expect(verify(change(build())).verdict).toBe('REJECT');
  });
});

describe('recorded vectors', () => {
  const dir = join(__dirname, '..', '..', 'vectors', 'audit-evidence');
  const load = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  if (process.env['ATP_WRITE_VECTORS'] === '1') {
    mkdirSync(dir, { recursive: true });
    const put = (name: string, value: unknown) => writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
    put('pinned-attestation-key.json', current.pinned);
    put('accept.json', build({ head: 11 }));
    const dropped = build({ head: 11 });
    dropped['events'].splice(3, 1);
    put('reject-dropped-event.json', dropped);
  }
  it('accepts the good one and rejects the one with a denial removed', () => {
    const keys = [load('pinned-attestation-key.json') as PinnedKey];
    expect(verify(load('accept.json'), { keys }).verdict).toBe('ACCEPT');
    expect(verify(load('reject-dropped-event.json'), { keys }).verdict).toBe('REJECT');
  });
});
