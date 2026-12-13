/**
 * EXPERIMENTAL verifier for atp.mandate-authority-export.v1.
 *
 * Fixtures are built here, independently of ATP Studio, with real ML-DSA keys: an attestation key,
 * an issuing operator, a delegating agent and an acting agent. The same bundle shape Studio emits
 * (atp-studio #188) is fed through the verifier with one pinned key. Slice 6 of the E2C checkpoint
 * feeds Studio's own export through this verifier in a separate process.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { jcsCanonicalize } from '../jcs';
import { buildTree, verifyInclusion } from '../merkle';
import {
  type Algorithm,
  MANDATE_DELEGATION_DOMAIN,
  MANDATE_ROOT_DOMAIN,
  type PinnedKey,
  verifyMandateAuthorityExport,
} from '../verify';

type Json = Record<string, any>;
const SCHEMES = { 'ML-DSA-65': ml_dsa65, 'ML-DSA-87': ml_dsa87 } as const;
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const utf8 = (s: string) => new TextEncoder().encode(s);
const jcs = (v: unknown) => utf8(jcsCanonicalize(v));
const digest = (v: unknown) => `sha256:${hex(sha256(jcs(v)))}`;
const ulid = (prefix: string, n: number) => `${prefix}_${'0'.repeat(25)}${'123456789ABCDEFGHJKMNPQRSTVWXYZ'[n]}`;
const seed = (label: string) => sha256(utf8(`SYNTHETIC atp-core verifier ${label}`));

interface Key {
  alg: Algorithm;
  publicKey: Uint8Array;
  sign(message: Uint8Array): string;
}
function key(label: string, alg: Algorithm): Key {
  const kp = SCHEMES[alg].keygen(seed(label));
  return { alg, publicKey: kp.publicKey, sign: (m) => b64u(SCHEMES[alg].sign(m, kp.secretKey)) };
}

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const TENANT = 'ten_verifier_fixture';
const ATK = ulid('atk', 1);
const iso = (ms: number) => new Date(ms).toISOString();

function buildBundle(alg: Algorithm, options: { approval?: boolean } = {}): { bundle: Json; pinned: PinnedKey } {
  const attest = key('attestation', 'ML-DSA-87');
  const operator = key(`operator ${alg}`, alg);
  const delegator = key(`delegator ${alg}`, alg);
  const actor = key(`actor ${alg}`, alg);
  const operatorDid = 'did:atp:ops_fixture';
  const operatorKeyId = 'key_fixture';
  const delegatorDid = 'did:atp:agt_delegator';
  const actorDid = 'did:atp:agt_actor';
  const attestSign = (statement: Json) => ({ statement, algorithm: attest.alg, signature: attest.sign(jcs(statement)) });

  const binding = (subjectKind: 'operator' | 'agent', subjectDid: string, keyId: string | null, k: Key) =>
    attestSign({
      type: 'atp.key-binding-statement.v1',
      tenantId: TENANT,
      subjectKind,
      subjectDid,
      keyId,
      algorithm: k.alg,
      publicKey: b64u(k.publicKey),
      observedAt: iso(NOW - 1000),
      attestationKeyId: ATK,
    });

  const window = { notBeforeMs: NOW - 3_600_000, expiresAtMs: NOW + 3_600_000 };
  const rootStatement = {
    domain: MANDATE_ROOT_DOMAIN,
    tenantId: TENANT,
    id: ulid('mnd', 1),
    version: 1,
    agentDid: delegatorDid,
    audience: 'urn:atp:test:verifier',
    ...window,
    constraints: { actions: ['transfer'], approvalRequired: false },
    issuerDid: operatorDid,
    issuerKeyId: operatorKeyId,
  };
  const rootDigest = digest(rootStatement);
  const hopStatement = {
    domain: MANDATE_DELEGATION_DOMAIN,
    tenantId: TENANT,
    id: ulid('mnd', 2),
    version: 1,
    agentDid: actorDid,
    audience: 'urn:atp:test:verifier',
    ...window,
    constraints: { actions: ['transfer'], approvalRequired: options.approval === true },
    parent: { id: rootStatement.id, version: 1, digest: rootDigest },
    delegatorDid,
  };
  const hopDigest = digest(hopStatement);
  const links = [
    { kind: 'root', statement: rootStatement, digest: rootDigest, signerDid: operatorDid, algorithm: alg, signature: operator.sign(jcs(rootStatement)) },
    { kind: 'delegation', statement: hopStatement, digest: hopDigest, signerDid: delegatorDid, algorithm: alg, signature: delegator.sign(jcs(hopStatement)) },
  ];
  const status = (st: Json, d: string, value = 'ACTIVE') =>
    attestSign({
      type: 'atp.mandate-status-statement.v1',
      tenantId: TENANT,
      mandateId: st['id'],
      version: 1,
      digest: d,
      status: value,
      revision: 1,
      observedAt: iso(NOW - 5_000),
      attestationKeyId: ATK,
    });

  const actionDigest = `sha256:${'ab'.repeat(32)}`;
  const receiptId = ulid('mrx', 1);
  const authorizedAt = NOW - 60_000;
  let approval: Json | null = null;
  if (options.approval) {
    const statement = {
      type: 'atp.mandate-approval-statement.v1',
      tenantId: TENANT,
      approvalId: ulid('apv', 1),
      operatorDid,
      operatorKeyId,
      agentDid: actorDid,
      mandateId: hopStatement.id,
      mandateVersion: 1,
      mandateDigest: hopDigest,
      actionDigest,
      approvedAt: iso(authorizedAt - 10_000),
      expiresAt: iso(authorizedAt + 200_000),
    };
    approval = { statement, algorithm: alg, signature: operator.sign(jcs(statement)) };
  }

  const bodies: Json[] = [
    { action: 'mandate.issued', actionKind: 'policy', actorDid: operatorDid, occurredAt: iso(NOW - 3_000_000), result: 'ALLOW', digest: rootDigest },
    ...(options.approval
      ? [{ action: 'mandate.approval.granted', actionKind: 'policy', actorDid: operatorDid, occurredAt: iso(authorizedAt - 10_000), result: 'ALLOW', approvalId: ulid('apv', 1) }]
      : []),
    { action: 'mandate.dispatch.authorized', actionKind: 'tool', actorDid, occurredAt: iso(authorizedAt), result: 'ALLOW', mandateId: hopStatement.id, mandateVersion: 1, mandateDigest: hopDigest, actionDigest },
    { action: 'mandate.dispatch.started', actionKind: 'tool', actorDid, occurredAt: iso(authorizedAt + 10), result: 'ALLOW', receiptId, actionDigest },
    { action: 'mandate.dispatch.succeeded', actionKind: 'tool', actorDid, occurredAt: iso(authorizedAt + 20), result: 'ALLOW', receiptId, actionDigest, resultDigest: `sha256:${'cd'.repeat(32)}` },
  ];
  let prev: Uint8Array = new Uint8Array(32);
  const chain = bodies.map((body, i) => {
    const canonical = jcsCanonicalize(body);
    const hash = sha256(new Uint8Array([...utf8(canonical), ...prev]));
    const link = { id: ulid('evt', i + 1), seq: i + 1, canonical, prevHash: hex(prev), hash: hex(hash) };
    prev = hash;
    return link;
  });
  const tree = buildTree(chain.map((e) => Buffer.from(e.hash, 'hex')));
  const batchId = ulid('anc', 1);
  const batch = attestSign({
    type: 'atp.audit-batch-root-statement.v1',
    tenantId: TENANT,
    batchId,
    fromSeq: 1,
    toSeq: chain.length,
    leafCount: chain.length,
    merkleProfile: 'atp-merkle-sha256-v1',
    merkleRoot: hex(tree.root),
    anchorDriver: 'local',
    anchorRef: null,
    anchoredAt: iso(NOW - 30_000),
    signedAt: iso(NOW - 20_000),
    attestationKeyId: ATK,
  });
  const events = chain.map((e, i) => ({
    ...e,
    batchId,
    path: (tree.paths[i] ?? []).map((s) => ({ side: s.side, hash: hex(s.hash) })),
  }));

  return {
    pinned: { id: ATK, algorithm: 'ML-DSA-87', publicKey: b64u(attest.publicKey) },
    bundle: {
      type: 'atp.mandate-authority-export.v1',
      tenantId: TENANT,
      receiptId,
      receiptState: 'SUCCEEDED',
      actionDigest,
      exportedAt: iso(NOW - 2_000),
      attestationKeyId: ATK,
      links,
      keyBindings: [
        binding('operator', operatorDid, operatorKeyId, operator),
        binding('agent', delegatorDid, null, delegator),
        binding('agent', actorDid, null, actor),
      ],
      statuses: [status(rootStatement, rootDigest), status(hopStatement, hopDigest)],
      approval,
      events,
      batchAttestations: [batch],
    },
  };
}

const verify = (bundle: unknown, pinned: PinnedKey, nowMs = NOW, maxStatusAgeMs = 60_000) =>
  verifyMandateAuthorityExport(bundle, { trustedAttestationKeys: [pinned], nowMs, maxStatusAgeMs });
const codes = (r: ReturnType<typeof verify>) => r.failures.map((f) => f.code);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe('EXPERIMENTAL mandate authority export verifier', () => {
  it('builds Merkle paths that verify for every leaf, including an odd promoted node', () => {
    const leaves = [1, 2, 3, 4, 5].map((n) => sha256(utf8(String(n))));
    const { root, paths } = buildTree(leaves);
    leaves.forEach((leaf, i) => expect(verifyInclusion(leaf, paths[i] ?? [], root)).toBe(true));
    expect(verifyInclusion(leaves[0] as Uint8Array, paths[1] ?? [], root)).toBe(false);
  });

  for (const alg of ['ML-DSA-65', 'ML-DSA-87'] as const) {
    it(`accepts a ${alg} lineage with an approval, with one pinned key`, () => {
      const { bundle, pinned } = buildBundle(alg, { approval: true });
      const result = verify(bundle, pinned);
      expect(result.failures).toEqual([]);
      expect(result.verdict).toBe('ACCEPT');
      expect(result.established).toMatchObject({
        rootIssuer: 'did:atp:ops_fixture',
        delegators: ['did:atp:agt_delegator'],
        actingAgent: 'did:atp:agt_actor',
        approvedBy: 'did:atp:ops_fixture',
        algorithms: [alg],
      });
    });
  }

  it('accepts a lineage that requires no approval and carries none', () => {
    const { bundle, pinned } = buildBundle('ML-DSA-87');
    expect(verify(bundle, pinned).verdict).toBe('ACCEPT');
  });

  describe('negative controls (ML-DSA-87 bundle)', () => {
    const fixture = buildBundle('ML-DSA-87', { approval: true });
    const reject = (change: (b: Json) => void, expected: string) => {
      const b = clone(fixture.bundle);
      change(b);
      const result = verify(b, fixture.pinned);
      expect(result.verdict).toBe('REJECT');
      expect(codes(result)).toContain(expected);
    };

    it('an attestation key the verifier did not pin', () => {
      const other = key('another attestation key', 'ML-DSA-87');
      const result = verify(fixture.bundle, { ...fixture.pinned, publicKey: b64u(other.publicKey) });
      expect(result.verdict).toBe('REJECT');
      expect(codes(result)).toEqual(expect.arrayContaining(['key_binding', 'status_unverified', 'batch_root']));
      expect(codes(verify(fixture.bundle, { ...fixture.pinned, id: ulid('atk', 2) }))).toEqual(['attestation_key_untrusted']);
    });
    it('a widened hop (any change to a signed statement)', () =>
      reject((b) => (b.links[1].statement.expiresAtMs += 10 ** 9), 'link_digest'));
    it('a delegation signed by an agent other than the parent grantee', () =>
      reject((b) => {
        b.links[1].signerDid = 'did:atp:agt_actor';
        b.links[1].statement.delegatorDid = 'did:atp:agt_actor';
      }, 'lineage'));
    it('a parameter set relabelled on a link', () =>
      reject((b) => (b.links[0].algorithm = 'ML-DSA-65'), 'link_signature'));
    it('a rewritten audit event', () =>
      reject((b) => (b.events[2].canonical = b.events[2].canonical.replace('"ALLOW"', '"DENY"')), 'event_hash'));
    it('an event moved outside its signed batch', () => reject((b) => (b.events[0].seq = 99), 'event_batch'));
    it('a broken inclusion path', () => reject((b) => b.events[1].path.pop(), 'event_inclusion'));
    it('status older than the freshness bound', () => {
      const result = verify(fixture.bundle, fixture.pinned, NOW + 3_600_000, 60_000);
      expect(codes(result)).toContain('status_stale');
    });
    it('a revoked link', () => {
      const attestation = buildBundle('ML-DSA-87', { approval: true });
      const st = attestation.bundle.statuses[0].statement;
      st.status = 'REVOKED';
      // Re-signed by the real attestation key: a truthful REVOKED status still rejects.
      const attest = key('attestation', 'ML-DSA-87');
      attestation.bundle.statuses[0].signature = attest.sign(jcs(st));
      expect(codes(verify(attestation.bundle, attestation.pinned))).toContain('status_not_active');
    });
    it('a revoked link still supports the historical receipt, and reports the revocation', () => {
      const f = buildBundle('ML-DSA-87', { approval: true });
      const st = f.bundle.statuses[0].statement;
      st.status = 'REVOKED';
      f.bundle.statuses[0].signature = key('attestation', 'ML-DSA-87').sign(jcs(st));
      const opts = { trustedAttestationKeys: [f.pinned], nowMs: NOW + 86_400_000, maxStatusAgeMs: 60_000 };
      const receipt = verifyMandateAuthorityExport(f.bundle, { ...opts, purpose: 'receipt' });
      expect(receipt.failures).toEqual([]);
      expect(receipt.established?.statuses[0]).toMatchObject({ status: 'REVOKED' });
      expect(receipt.established?.oldestStatusObservedAt).toBeNull();
      // The same bundle cannot authorize a new action.
      expect(codes(verifyMandateAuthorityExport(f.bundle, { ...opts, nowMs: NOW }))).toContain('status_not_active');
      // Receipt purpose still rejects a status statement the pinned key did not sign.
      f.bundle.statuses[0].statement.status = 'ACTIVE';
      expect(codes(verifyMandateAuthorityExport(f.bundle, { ...opts, purpose: 'receipt' }))).toContain('status_unverified');
    });
    it('a removed approval when the leaf requires one', () => reject((b) => (b.approval = null), 'approval'));
    it('an approval of a different action', () =>
      reject((b) => (b.approval.statement.actionDigest = `sha256:${'00'.repeat(32)}`), 'approval'));
    it('an authorization outside a link\'s validity window', () =>
      reject((b) => (b.links[0].statement.expiresAtMs = NOW - 120_000), 'link_digest'));
    it('a receipt that did not succeed', () => reject((b) => (b.receiptState = 'UNCERTAIN'), 'receipt_state'));
    it('an unknown member', () => reject((b) => (b.extra = true), 'bundle_shape'));
    it('a missing key binding for a signer', () =>
      reject((b) => b.keyBindings.splice(1, 1), 'link_signer_unbound'));
  });

  /**
   * Committed vectors: what a second implementation checks itself against, and what the CLI is run
   * on in a separate process. Regenerate with WRITE_VECTORS=1 (signatures are randomized, so the
   * files change on every regeneration; the verdicts do not).
   */
  describe('committed test vectors', () => {
    const dir = join(__dirname, '..', '..', 'vectors');
    const VECTOR_NOW = '2026-12-10T12:00:00.000Z';
    if (process.env['WRITE_VECTORS'] === '1') {
      mkdirSync(dir, { recursive: true });
      for (const alg of ['ML-DSA-65', 'ML-DSA-87'] as const) {
        const { bundle, pinned } = buildBundle(alg, { approval: true });
        const name = alg.toLowerCase();
        writeFileSync(join(dir, `accept-${name}.json`), `${JSON.stringify(bundle, null, 1)}\n`);
        writeFileSync(join(dir, 'pinned-attestation-key.json'), `${JSON.stringify(pinned, null, 1)}\n`);
        const tampered = clone(bundle);
        tampered.links[1].statement.expiresAtMs += 10 ** 9;
        writeFileSync(join(dir, `reject-widened-hop-${name}.json`), `${JSON.stringify(tampered, null, 1)}\n`);
      }
    }
    const read = (file: string): unknown => JSON.parse(readFileSync(join(dir, file), 'utf8'));

    it('exist', () => {
      expect(existsSync(join(dir, 'pinned-attestation-key.json'))).toBe(true);
    });
    for (const name of ['ml-dsa-65', 'ml-dsa-87']) {
      it(`accept-${name}.json is accepted and reject-widened-hop-${name}.json is rejected`, () => {
        const pinned = read('pinned-attestation-key.json') as PinnedKey;
        const nowMs = Date.parse(VECTOR_NOW);
        const accepted = verify(read(`accept-${name}.json`), pinned, nowMs);
        expect(accepted.failures).toEqual([]);
        expect(accepted.verdict).toBe('ACCEPT');
        const rejected = verify(read(`reject-widened-hop-${name}.json`), pinned, nowMs);
        expect(rejected.verdict).toBe('REJECT');
        expect(codes(rejected)).toContain('link_digest');
      });
    }
  });
});
