/**
 * EXPERIMENTAL: independent verification of signed audit evidence
 * (`atp.audit-evidence-export.v1`). The format is described in SPEC-AUDIT-EVIDENCE.md.
 *
 * Reads one bundle and the attestation keys pinned out of band. No network, no database. Fails
 * closed: anything unknown, missing or malformed is a failure, and every failure is listed.
 *
 * An event's sequence number and id are not part of its hash. The number is established by the hash
 * links, the signed end hashes and the event's position in its batch's tree. The id is established
 * by nothing, so it is never reported as proven.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { AUDIT_MERKLE_PROFILE, type PathStep, verifyInclusion } from './merkle.js';
import {
  type Algorithm,
  AUDIT_BATCH_ROOT_STATEMENT_TYPE,
  b64urlDecode,
  type Failure,
  hasExactly,
  HEX64,
  hex,
  isCanonicalizable,
  ISO_MS,
  isObj,
  isStr,
  jcs,
  type Obj,
  type PinnedKey,
  SCHEMES,
  utf8,
  verifySig,
} from './verify.js';

export const AUDIT_EVIDENCE_EXPORT_TYPE = 'atp.audit-evidence-export.v1';
export const AUDIT_EXPORT_STATEMENT_TYPE = 'atp.audit-export-statement.v1';

export interface AuditEvidenceOptions {
  /** Every attestation key the verifier trusts, including retired ones that signed older batches. */
  readonly trustedAttestationKeys: readonly PinnedKey[];
  /** When given, evidence from any other workspace is rejected. */
  readonly expectedTenantId?: string;
}

export interface AuditEvidenceResult {
  readonly verdict: 'ACCEPT' | 'REJECT';
  readonly failures: readonly Failure[];
  /** Present only on ACCEPT. */
  readonly established?: {
    readonly tenantId: string;
    readonly fromSeq: number;
    readonly toSeq: number;
    readonly eventCount: number;
    /** True when the range begins at the workspace's first event. */
    readonly startsAtFirstEvent: boolean;
    /** Equal to an adjoining earlier bundle's `lastHash`. */
    readonly firstPrevHash: string;
    readonly lastHash: string;
    readonly chainHeadSeq: number;
    /** Events that existed at export time, after `toSeq`, and are not in this bundle. */
    readonly laterEventsNotIncluded: number;
    readonly exportedAt: string;
    /** `local` means no outside witness: only the attestation key vouches for the roots. */
    readonly anchorDrivers: readonly string[];
    readonly attestationKeyIds: readonly string[];
    readonly algorithms: readonly Algorithm[];
  };
}

const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isHex64 = (v: unknown): v is string => isStr(v) && HEX64.test(v);
const isTime = (v: unknown): v is string => isStr(v) && ISO_MS.test(v);

/** The sides a genuine path has for leaf `index` of `count`; an odd node is promoted, no step. */
function expectedSides(index: number, count: number): string {
  const sides: string[] = [];
  for (let i = index, n = count; n > 1; i = Math.floor(i / 2), n = Math.ceil(n / 2)) {
    if (i % 2 === 1) sides.push('left');
    else if (i + 1 < n) sides.push('right');
  }
  return sides.join();
}

function readPath(path: unknown): PathStep[] | undefined {
  if (!Array.isArray(path)) return undefined;
  const steps: PathStep[] = [];
  for (const s of path) {
    if (!isObj(s) || !hasExactly(s, ['side', 'hash']) || !isHex64(s['hash'])) return undefined;
    const side = s['side'];
    if (side !== 'left' && side !== 'right') return undefined;
    steps.push({ side, hash: Uint8Array.from(Buffer.from(s['hash'], 'hex')) });
  }
  return steps;
}

export function verifyAuditEvidenceExport(input: unknown, options: AuditEvidenceOptions): AuditEvidenceResult {
  const failures: Failure[] = [];
  const fail = (code: string, detail: string) => failures.push({ code, detail });
  const reject = (): AuditEvidenceResult => ({ verdict: 'REJECT', failures });

  if (!isCanonicalizable(input)) {
    fail('bundle_shape', 'The bundle holds a value canonical JSON cannot represent.');
    return reject();
  }
  const coverage = isObj(input) ? input['coverage'] : undefined;
  const st = isObj(coverage) ? coverage['statement'] : undefined;
  if (
    !isObj(input) ||
    input['type'] !== AUDIT_EVIDENCE_EXPORT_TYPE ||
    !hasExactly(input, ['type', 'coverage', 'events', 'batchAttestations']) ||
    !isObj(coverage) ||
    !hasExactly(coverage, ['statement', 'algorithm', 'signature']) ||
    !isObj(st) ||
    st['type'] !== AUDIT_EXPORT_STATEMENT_TYPE ||
    !hasExactly(st, [
      'type', 'tenantId', 'fromSeq', 'toSeq', 'eventCount', 'firstPrevHash', 'lastHash',
      'chainHeadSeq', 'exportedAt', 'attestationKeyId',
    ])
  ) {
    fail('bundle_shape', `Not an ${AUDIT_EVIDENCE_EXPORT_TYPE} bundle, or it has unknown or missing members.`);
    return reject();
  }
  const { tenantId, fromSeq, toSeq, eventCount, firstPrevHash, lastHash, chainHeadSeq, exportedAt } = st;
  const events = input['events'];
  const batches = input['batchAttestations'];
  if (
    !isStr(tenantId) || tenantId === '' || !isSeq(fromSeq) || !isSeq(toSeq) || toSeq < fromSeq ||
    eventCount !== toSeq - fromSeq + 1 || !isHex64(firstPrevHash) || !isHex64(lastHash) ||
    !isSeq(chainHeadSeq) || chainHeadSeq < toSeq || !isTime(exportedAt) ||
    !isStr(st['attestationKeyId']) || !Array.isArray(events) || !Array.isArray(batches)
  ) {
    fail('bundle_shape', 'The coverage statement, events or batch attestations are malformed.');
    return reject();
  }
  if (options.expectedTenantId !== undefined && tenantId !== options.expectedTenantId) {
    fail('tenant', `The evidence belongs to ${tenantId}, not ${options.expectedTenantId}.`);
  }

  const usedKeys = new Map<string, Algorithm>();
  /** Undefined when the named key is not pinned; otherwise whether the pinned key signed it. */
  const attested = (statement: Obj, alg: unknown, signature: unknown): boolean | undefined => {
    const pinned = options.trustedAttestationKeys.find((k) => k.id === statement['attestationKeyId']);
    const key = pinned && Object.hasOwn(SCHEMES, pinned.algorithm) ? b64urlDecode(pinned.publicKey) : undefined;
    if (!pinned || !key || key.length !== SCHEMES[pinned.algorithm].publicKey) return undefined;
    if (alg !== pinned.algorithm || !verifySig(alg, key, jcs(statement), signature)) return false;
    usedKeys.set(pinned.id, pinned.algorithm);
    return true;
  };

  const covered = attested(st, coverage['algorithm'], coverage['signature']);
  if (covered === undefined) {
    fail('attestation_key_untrusted', `The coverage statement names ${st['attestationKeyId']}, which is not pinned.`);
  } else if (!covered) {
    fail('coverage_signature', 'The coverage statement is not signed by the pinned key, or was changed after signing.');
  }

  // --- Signed batch roots.
  const roots = new Map<string, { from: number; to: number; root: Uint8Array; driver: string; used: boolean }>();
  for (const b of batches) {
    const s = isObj(b) ? b['statement'] : undefined;
    if (
      !isObj(b) ||
      !hasExactly(b, ['statement', 'algorithm', 'signature']) ||
      !isObj(s) ||
      !hasExactly(s, [
        'type', 'tenantId', 'batchId', 'fromSeq', 'toSeq', 'leafCount', 'merkleProfile', 'merkleRoot',
        'anchorDriver', 'anchorRef', 'anchoredAt', 'signedAt', 'attestationKeyId',
      ]) ||
      s['type'] !== AUDIT_BATCH_ROOT_STATEMENT_TYPE ||
      s['merkleProfile'] !== AUDIT_MERKLE_PROFILE ||
      s['tenantId'] !== tenantId ||
      !isStr(s['batchId']) || roots.has(s['batchId']) ||
      !isSeq(s['fromSeq']) || !isSeq(s['toSeq']) || s['leafCount'] !== s['toSeq'] - s['fromSeq'] + 1 ||
      !isHex64(s['merkleRoot']) || !isStr(s['anchorDriver']) ||
      !(s['anchorRef'] === null || isStr(s['anchorRef'])) || !isTime(s['anchoredAt']) || !isTime(s['signedAt']) ||
      attested(s, b['algorithm'], b['signature']) !== true
    ) {
      fail('batch_root', `Batch root ${isObj(s) && isStr(s['batchId']) ? s['batchId'] : ''} is malformed, repeated, for another workspace, or not signed by a pinned key.`);
      continue;
    }
    roots.set(s['batchId'], {
      from: s['fromSeq'],
      to: s['toSeq'],
      root: Uint8Array.from(Buffer.from(s['merkleRoot'], 'hex')),
      driver: s['anchorDriver'],
      used: false,
    });
  }

  // --- Events: every number of the range once, in order, linked, and under a signed root.
  if (events.length !== eventCount) {
    fail('coverage_count', `The signed coverage is ${String(eventCount)} events; the bundle carries ${events.length}.`);
  }
  let previous: string = firstPrevHash;
  events.forEach((e: unknown, i: number) => {
    const at = `Event at position ${i + 1}`;
    const steps = isObj(e) ? readPath(e['path']) : undefined;
    if (
      !isObj(e) || !hasExactly(e, ['id', 'seq', 'canonical', 'prevHash', 'hash', 'batchId', 'path']) ||
      !isStr(e['id']) || !isSeq(e['seq']) || !isStr(e['canonical']) || !isHex64(e['prevHash']) ||
      !isHex64(e['hash']) || !isStr(e['batchId']) || !steps
    ) {
      fail('event', `${at} is malformed.`);
      return;
    }
    const { seq, canonical, prevHash, hash } = e;
    if (seq !== fromSeq + i) fail('event_sequence', `${at} is numbered ${seq}, not ${fromSeq + i}.`);
    if (prevHash !== previous) fail('event_link', `Event ${seq} does not follow the event before it.`);
    previous = hash;
    const digest = sha256(new Uint8Array([...utf8(canonical), ...Buffer.from(prevHash, 'hex')]));
    if (hex(digest) !== hash) fail('event_hash', `Event ${seq}'s text does not hash to its chain hash.`);
    try {
      if (!isObj(JSON.parse(canonical))) fail('event', `Event ${seq}'s text is not a JSON object.`);
    } catch {
      fail('event', `Event ${seq}'s text is not JSON.`);
    }
    const batch = roots.get(e['batchId']);
    if (!batch || seq < batch.from || seq > batch.to) {
      fail('event_batch', `Event ${seq} is not inside a signed batch.`);
      return;
    }
    batch.used = true;
    if (!verifyInclusion(digest, steps, batch.root)) {
      fail('event_inclusion', `Event ${seq} is not under its batch's signed root.`);
    }
    if (steps.map((s) => s.side).join() !== expectedSides(seq - batch.from, batch.to - batch.from + 1)) {
      fail('event_position', `Event ${seq}'s proof is for a different place in its batch.`);
    }
  });
  if (previous !== lastHash) fail('coverage_hashes', 'The last event is not the one the coverage statement signed.');
  if (fromSeq === 1 && !/^0{64}$/.test(firstPrevHash)) {
    fail('coverage_hashes', 'The first event of a chain must follow an all-zero hash.');
  }
  for (const [id, batch] of roots) {
    if (!batch.used) fail('batch_unused', `Batch ${id} covers no event in the bundle.`);
  }

  if (failures.length > 0) return reject();
  return {
    verdict: 'ACCEPT',
    failures,
    established: {
      tenantId,
      fromSeq,
      toSeq,
      eventCount: events.length,
      startsAtFirstEvent: fromSeq === 1,
      firstPrevHash,
      lastHash,
      chainHeadSeq,
      laterEventsNotIncluded: chainHeadSeq - toSeq,
      exportedAt,
      anchorDrivers: [...new Set([...roots.values()].map((r) => r.driver))].sort(),
      attestationKeyIds: [...usedKeys.keys()].sort(),
      algorithms: [...new Set(usedKeys.values())].sort(),
    },
  };
}
