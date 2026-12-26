/**
 * EXPERIMENTAL: independent verification of an ATP mandate authority export
 * (`atp.mandate-authority-export.v1`). The format is described in SPEC.md in this package.
 *
 * The verifier reads one bundle and the attestation key(s) it pins out of band. It makes no
 * network call and reads no database. Nothing in the bundle is trusted because the bundle says so:
 * every operator and agent key must arrive in a key binding signed by a pinned attestation key, and
 * every audit event must hash to a leaf under a batch root signed by one.
 *
 * Fails closed. An unknown type, member, algorithm or profile is a failure, not a skip. The result
 * lists every failure found, so a holder can see all of what is wrong at once.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { jcsCanonicalize } from './jcs.js';
import { AUDIT_MERKLE_PROFILE, verifyInclusion } from './merkle.js';

export const MANDATE_AUTHORITY_EXPORT_TYPE = 'atp.mandate-authority-export.v1';
export const KEY_BINDING_STATEMENT_TYPE = 'atp.key-binding-statement.v1';
export const MANDATE_STATUS_STATEMENT_TYPE = 'atp.mandate-status-statement.v1';
export const AUDIT_BATCH_ROOT_STATEMENT_TYPE = 'atp.audit-batch-root-statement.v1';
export const MANDATE_APPROVAL_STATEMENT_TYPE = 'atp.mandate-approval-statement.v1';
export const MANDATE_ROOT_DOMAIN = 'atp.mandate-grant.v0.2';
export const MANDATE_DELEGATION_DOMAIN = 'atp.mandate-delegation.experimental.v0.1';

export type Algorithm = 'ML-DSA-65' | 'ML-DSA-87';
export const SCHEMES = {
  'ML-DSA-65': { scheme: ml_dsa65, publicKey: 1952, signature: 3309 },
  'ML-DSA-87': { scheme: ml_dsa87, publicKey: 2592, signature: 4627 },
} as const;

export interface PinnedKey {
  readonly id: string;
  readonly algorithm: Algorithm;
  /** Raw FIPS 204 public key, base64url. */
  readonly publicKey: string;
}

export interface VerifyOptions {
  /** The attestation keys the verifier trusts. The bundle must name one of them. */
  readonly trustedAttestationKeys: readonly PinnedKey[];
  /** The verifier's own clock, in ms. */
  readonly nowMs: number;
  /** Maximum accepted age of each status statement. Applies to purpose 'new-action' only. */
  readonly maxStatusAgeMs: number;
  /**
   * The question being asked. Default 'new-action'.
   * - 'new-action': may this lineage authorize a new action now? Everything below, and every link
   *   must have a fresh ACTIVE status for its exact version and digest.
   * - 'receipt': did the recorded action happen under properly granted, delegated and approved
   *   authority? Status statements must still be signed by a pinned key and are reported, but a
   *   link that was paused, revoked or superseded afterwards does not undo a past receipt.
   */
  readonly purpose?: 'new-action' | 'receipt';
}

export interface Failure {
  readonly code: string;
  readonly detail: string;
}

export interface VerifyResult {
  readonly verdict: 'ACCEPT' | 'REJECT';
  readonly failures: readonly Failure[];
  /** Present only on ACCEPT: what was established. */
  readonly established?: {
    readonly tenantId: string;
    readonly receiptId: string;
    readonly actionDigest: string;
    readonly rootIssuer: string;
    readonly delegators: readonly string[];
    readonly actingAgent: string;
    readonly approvedBy: string | null;
    readonly algorithms: readonly Algorithm[];
    readonly purpose: 'new-action' | 'receipt';
    /** Each link's attested status as reported, root first. */
    readonly statuses: readonly { readonly mandateId: string; readonly status: string; readonly observedAt: string }[];
    /** Null for purpose 'receipt', where freshness is not evaluated. */
    readonly oldestStatusObservedAt: string | null;
  };
}

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isStr = (v: unknown): v is string => typeof v === 'string';
/** Any value as text. String() throws on an object such as {"toString":null}, which is valid JSON. */
const text = (v: unknown): string => (isStr(v) ? v : JSON.stringify(v) ?? 'undefined');
const isAlg = (v: unknown): v is Algorithm => v === 'ML-DSA-65' || v === 'ML-DSA-87';
const B64URL = /^[A-Za-z0-9_-]+$/;
export const HEX64 = /^[a-f0-9]{64}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
export const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function b64urlDecode(s: string): Uint8Array | undefined {
  if (!B64URL.test(s)) return undefined;
  const bytes = Uint8Array.from(Buffer.from(s, 'base64url'));
  return Buffer.from(bytes).toString('base64url') === s ? bytes : undefined;
}
export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
export const jcs = (v: unknown): Uint8Array => utf8(jcsCanonicalize(v));
/**
 * False when canonical JSON cannot represent the value: a number such as 1e400, which JSON.parse
 * reads as Infinity, or nesting too deep to walk. Checked once, before anything is hashed, so a
 * hostile bundle is a rejection and never an exception.
 */
export function isCanonicalizable(v: unknown): boolean {
  try {
    jcsCanonicalize(v);
    return true;
  } catch {
    return false;
  }
}
const digestOf = (bytes: Uint8Array): string => `sha256:${hex(sha256(bytes))}`;

export function verifySig(alg: unknown, publicKey: Uint8Array, message: Uint8Array, signatureB64: unknown): boolean {
  if (!isAlg(alg) || !isStr(signatureB64)) return false;
  const p = SCHEMES[alg];
  const sig = b64urlDecode(signatureB64);
  if (!sig || sig.length !== p.signature || publicKey.length !== p.publicKey) return false;
  try {
    return p.scheme.verify(sig, message, publicKey);
  } catch {
    return false;
  }
}

/** Exactly these members, nothing more, nothing missing. */
export function hasExactly(o: Obj, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
}

export function verifyMandateAuthorityExport(input: unknown, options: VerifyOptions): VerifyResult {
  const failures: Failure[] = [];
  const fail = (code: string, detail: string) => failures.push({ code, detail });
  const reject = (): VerifyResult => ({ verdict: 'REJECT', failures });
  const purpose = options.purpose ?? 'new-action';
  if (purpose !== 'new-action' && purpose !== 'receipt') {
    fail('options', 'purpose must be new-action or receipt.');
    return reject();
  }
  const reported: { mandateId: string; status: string; observedAt: string }[] = [];

  if (!isCanonicalizable(input)) {
    fail('bundle_shape', 'The bundle holds a value canonical JSON cannot represent.');
    return reject();
  }
  if (
    !isObj(input) ||
    input['type'] !== MANDATE_AUTHORITY_EXPORT_TYPE ||
    !hasExactly(input, [
      'type', 'tenantId', 'receiptId', 'receiptState', 'actionDigest', 'exportedAt',
      'attestationKeyId', 'links', 'keyBindings', 'statuses', 'approval', 'events',
      'batchAttestations',
    ])
  ) {
    fail('bundle_shape', `Not an ${MANDATE_AUTHORITY_EXPORT_TYPE} bundle, or it has unknown or missing members.`);
    return reject();
  }
  const b = input;
  const tenantId = b['tenantId'];
  const receiptId = b['receiptId'];
  const actionDigest = b['actionDigest'];
  if (!isStr(tenantId) || !isStr(receiptId) || !isStr(actionDigest) || !DIGEST.test(actionDigest)) {
    fail('bundle_shape', 'tenantId, receiptId or actionDigest is malformed.');
    return reject();
  }
  if (b['receiptState'] !== 'SUCCEEDED') {
    fail('receipt_state', `The receipt is ${text(b['receiptState'])}, not SUCCEEDED.`);
  }

  // --- The pinned attestation key.
  const pinned = options.trustedAttestationKeys.find((k) => k.id === b['attestationKeyId']);
  const pinnedKey = pinned ? b64urlDecode(pinned.publicKey) : undefined;
  if (!pinned || !pinnedKey || pinnedKey.length !== SCHEMES[pinned.algorithm].publicKey) {
    fail('attestation_key_untrusted', `The bundle names ${text(b['attestationKeyId'])}, which is not pinned.`);
    return reject();
  }
  const attested = (statement: unknown, alg: unknown, signature: unknown): boolean =>
    isObj(statement) &&
    statement['attestationKeyId'] === pinned.id &&
    statement['tenantId'] === tenantId &&
    alg === pinned.algorithm &&
    verifySig(alg, pinnedKey, jcs(statement), signature);

  // --- Key bindings.
  const operators = new Map<string, { alg: Algorithm; key: Uint8Array }>();
  const agents = new Map<string, { alg: Algorithm; key: Uint8Array }>();
  const bindings = Array.isArray(b['keyBindings']) ? b['keyBindings'] : [];
  for (const kb of bindings) {
    const st = isObj(kb) ? kb['statement'] : undefined;
    if (
      !isObj(kb) ||
      !hasExactly(kb, ['statement', 'algorithm', 'signature']) ||
      !isObj(st) ||
      st['type'] !== KEY_BINDING_STATEMENT_TYPE ||
      !hasExactly(st, ['type', 'tenantId', 'subjectKind', 'subjectDid', 'keyId', 'algorithm', 'publicKey', 'observedAt', 'attestationKeyId']) ||
      !attested(st, kb['algorithm'], kb['signature'])
    ) {
      fail('key_binding', `A key binding is malformed or not signed by the pinned key${isObj(st) ? ` (${text(st['subjectDid'])})` : ''}.`);
      continue;
    }
    const alg = st['algorithm'];
    const key = isStr(st['publicKey']) ? b64urlDecode(st['publicKey']) : undefined;
    if (!isAlg(alg) || !key || key.length !== SCHEMES[alg].publicKey) {
      fail('key_binding', `The key bound to ${text(st['subjectDid'])} is malformed.`);
      continue;
    }
    if (st['subjectKind'] === 'operator' && isStr(st['keyId'])) {
      operators.set(`${text(st['subjectDid'])}|${st['keyId']}`, { alg, key });
    } else if (st['subjectKind'] === 'agent' && st['keyId'] === null) {
      agents.set(text(st['subjectDid']), { alg, key });
    } else {
      fail('key_binding', `A key binding for ${text(st['subjectDid'])} has an invalid subject.`);
    }
  }

  // --- Lineage.
  const links = Array.isArray(b['links']) ? b['links'] : [];
  if (links.length === 0) fail('lineage', 'The bundle has no lineage.');
  const statuses = Array.isArray(b['statuses']) ? b['statuses'] : [];
  const algorithms = new Set<Algorithm>();
  const delegators: string[] = [];
  let rootIssuer = '';
  let oldestStatus = Number.POSITIVE_INFINITY;
  let previous: { st: Obj; digest: string } | undefined;
  links.forEach((link: unknown, i: number) => {
    const st = isObj(link) ? link['statement'] : undefined;
    if (!isObj(link) || !hasExactly(link, ['kind', 'statement', 'digest', 'signerDid', 'algorithm', 'signature']) || !isObj(st)) {
      fail('lineage', `Link ${i} is malformed.`);
      previous = undefined;
      return;
    }
    const digest = link['digest'];
    if (!isStr(digest) || !DIGEST.test(digest) || digestOf(jcs(st)) !== digest) {
      fail('link_digest', `Link ${i}'s statement does not hash to its digest.`);
    }
    if (st['tenantId'] !== tenantId) fail('lineage', `Link ${i} belongs to another tenant.`);
    let key: { alg: Algorithm; key: Uint8Array } | undefined;
    if (i === 0) {
      const ok =
        link['kind'] === 'root' &&
        st['domain'] === MANDATE_ROOT_DOMAIN &&
        st['issuerDid'] === link['signerDid'] &&
        !('parent' in st);
      if (!ok) fail('lineage', 'The first link is not a root grant.');
      key = operators.get(`${text(st['issuerDid'])}|${text(st['issuerKeyId'])}`);
      rootIssuer = text(st['issuerDid']);
    } else {
      const parent = st['parent'];
      const ok =
        link['kind'] === 'delegation' &&
        st['domain'] === MANDATE_DELEGATION_DOMAIN &&
        previous !== undefined &&
        isObj(parent) &&
        parent['id'] === previous.st['id'] &&
        parent['version'] === previous.st['version'] &&
        parent['digest'] === previous.digest &&
        st['delegatorDid'] === link['signerDid'] &&
        // The delegator must be the agent the parent link was granted to.
        link['signerDid'] === previous.st['agentDid'];
      if (!ok) fail('lineage', `Link ${i} does not chain from link ${i - 1}.`);
      key = agents.get(text(link['signerDid']));
      delegators.push(text(link['signerDid']));
    }
    if (!key) {
      fail('link_signer_unbound', `Link ${i}'s signer has no attested key binding.`);
    } else if (key.alg !== link['algorithm'] || !verifySig(link['algorithm'], key.key, jcs(st), link['signature'])) {
      fail('link_signature', `Link ${i}'s signature does not verify under its signer's bound key and parameter set.`);
    } else if (isAlg(link['algorithm'])) {
      algorithms.add(link['algorithm']);
    }
    // Status for this link: signed, for this exact version and digest, ACTIVE, and fresh.
    const status = statuses.find(
      (s: unknown) => isObj(s) && isObj(s['statement']) && s['statement']['mandateId'] === st['id'],
    ) as Obj | undefined;
    const sst = status?.['statement'];
    if (
      !status ||
      !isObj(sst) ||
      !hasExactly(status, ['statement', 'algorithm', 'signature']) ||
      sst['type'] !== MANDATE_STATUS_STATEMENT_TYPE ||
      !attested(sst, status['algorithm'], status['signature'])
    ) {
      fail('status_unverified', `Link ${i} has no status statement signed by the pinned key.`);
    } else if (purpose === 'receipt') {
      reported.push({ mandateId: text(st['id']), status: text(sst['status']), observedAt: text(sst['observedAt']) });
    } else {
      reported.push({ mandateId: text(st['id']), status: text(sst['status']), observedAt: text(sst['observedAt']) });
      const observed = isStr(sst['observedAt']) && ISO_MS.test(sst['observedAt']) ? Date.parse(sst['observedAt']) : Number.NaN;
      if (sst['version'] !== st['version'] || sst['digest'] !== digest) {
        fail('status_mismatch', `Link ${i}'s status names another version or digest.`);
      } else if (sst['status'] !== 'ACTIVE') {
        fail('status_not_active', `Link ${i} is ${text(sst['status'])}.`);
      } else if (!Number.isFinite(observed) || options.nowMs - observed > options.maxStatusAgeMs || observed > options.nowMs + 60_000) {
        fail('status_stale', `Link ${i}'s status was observed at ${text(sst['observedAt'])}, outside the freshness bound.`);
      } else {
        oldestStatus = Math.min(oldestStatus, observed);
      }
    }
    previous = { st, digest: isStr(digest) ? digest : '' };
  });
  const leaf = isObj(links.at(-1)) ? (links.at(-1) as Obj) : undefined;
  const leafSt = isObj(leaf?.['statement']) ? (leaf?.['statement'] as Obj) : undefined;

  // --- Events under signed batch roots.
  const batchRoots = new Map<string, Obj>();
  for (const ba of Array.isArray(b['batchAttestations']) ? b['batchAttestations'] : []) {
    const st = isObj(ba) ? ba['statement'] : undefined;
    if (
      !isObj(ba) ||
      !hasExactly(ba, ['statement', 'algorithm', 'signature']) ||
      !isObj(st) ||
      st['type'] !== AUDIT_BATCH_ROOT_STATEMENT_TYPE ||
      st['merkleProfile'] !== AUDIT_MERKLE_PROFILE ||
      !attested(st, ba['algorithm'], ba['signature'])
    ) {
      fail('batch_root', 'A batch root statement is malformed, uses an unknown profile, or is not signed by the pinned key.');
      continue;
    }
    batchRoots.set(text(st['batchId']), st);
  }
  const bodies: Obj[] = [];
  for (const e of Array.isArray(b['events']) ? b['events'] : []) {
    if (!isObj(e) || !hasExactly(e, ['id', 'seq', 'canonical', 'prevHash', 'hash', 'batchId', 'path'])) {
      fail('event', 'An event is malformed.');
      continue;
    }
    const { canonical, prevHash, hash, path, seq } = e;
    const batch = batchRoots.get(text(e['batchId']));
    if (!isStr(canonical) || !isStr(prevHash) || !HEX64.test(prevHash) || !isStr(hash) || !HEX64.test(hash) || !Array.isArray(path) || typeof seq !== 'number') {
      fail('event', `Event ${text(e['id'])} is malformed.`);
      continue;
    }
    const recomputed = hex(sha256(new Uint8Array([...utf8(canonical), ...Buffer.from(prevHash, 'hex')])));
    if (recomputed !== hash) {
      fail('event_hash', `Event ${text(e['id'])}'s text does not hash to its chain hash.`);
      continue;
    }
    if (!batch || typeof batch['fromSeq'] !== 'number' || typeof batch['toSeq'] !== 'number' || seq < batch['fromSeq'] || seq > batch['toSeq']) {
      fail('event_batch', `Event ${text(e['id'])} is not inside a signed batch.`);
      continue;
    }
    const steps = path.map((s: unknown) => ({
      side: isObj(s) && s['side'] === 'left' ? ('left' as const) : ('right' as const),
      hash: Uint8Array.from(Buffer.from(isObj(s) && isStr(s['hash']) && HEX64.test(s['hash']) ? s['hash'] : '', 'hex')),
    }));
    if (!verifyInclusion(Buffer.from(hash, 'hex'), steps, Buffer.from(text(batch['merkleRoot']), 'hex'))) {
      fail('event_inclusion', `Event ${text(e['id'])}'s inclusion proof does not reach its batch's signed root.`);
      continue;
    }
    try {
      const body = JSON.parse(canonical) as unknown;
      if (isObj(body)) bodies.push(body);
    } catch {
      fail('event', `Event ${text(e['id'])}'s text is not JSON.`);
    }
  }

  // --- The dispatch itself, as recorded in the attested chain.
  const authorized = bodies.find((x) => x['action'] === 'mandate.dispatch.authorized');
  const succeeded = bodies.find(
    (x) => x['action'] === 'mandate.dispatch.succeeded' && x['receiptId'] === receiptId,
  );
  if (
    !authorized ||
    authorized['mandateId'] !== leafSt?.['id'] ||
    authorized['mandateVersion'] !== leafSt?.['version'] ||
    authorized['mandateDigest'] !== leaf?.['digest'] ||
    authorized['actionDigest'] !== actionDigest
  ) {
    fail('dispatch_authorized', 'No attested authorization of this action under the leaf mandate.');
  }
  if (!succeeded || succeeded['actionDigest'] !== actionDigest) {
    fail('dispatch_succeeded', 'No attested completion of this receipt for this action.');
  }
  const actingAgent = isStr(authorized?.['actorDid']) ? authorized['actorDid'] : '';
  if (actingAgent !== leafSt?.['agentDid']) {
    fail('acting_agent', 'The agent that acted is not the agent the leaf mandate was granted to.');
  }
  // Every link's validity window must contain the authorization.
  const authorizedAt = isStr(authorized?.['occurredAt']) ? Date.parse(authorized['occurredAt']) : Number.NaN;
  links.forEach((link: unknown, i: number) => {
    const st = isObj(link) && isObj(link['statement']) ? link['statement'] : undefined;
    const nb = st?.['notBeforeMs'];
    const exp = st?.['expiresAtMs'];
    if (typeof nb !== 'number' || typeof exp !== 'number' || !(authorizedAt >= nb && authorizedAt < exp)) {
      fail('validity_window', `The authorization falls outside link ${i}'s validity window.`);
    }
  });

  // --- Approval, when the leaf requires it.
  let approvedBy: string | null = null;
  const constraints = isObj(leafSt?.['constraints']) ? (leafSt?.['constraints'] as Obj) : undefined;
  const approval = b['approval'];
  if (constraints?.['approvalRequired'] === true || approval !== null) {
    const st = isObj(approval) ? approval['statement'] : undefined;
    const key = isObj(st) ? operators.get(`${text(st['operatorDid'])}|${text(st['operatorKeyId'])}`) : undefined;
    if (
      !isObj(approval) ||
      !hasExactly(approval, ['statement', 'algorithm', 'signature']) ||
      !isObj(st) ||
      st['type'] !== MANDATE_APPROVAL_STATEMENT_TYPE ||
      st['tenantId'] !== tenantId ||
      st['actionDigest'] !== actionDigest ||
      st['mandateId'] !== leafSt?.['id'] ||
      st['mandateVersion'] !== leafSt?.['version'] ||
      st['mandateDigest'] !== leaf?.['digest'] ||
      st['agentDid'] !== actingAgent
    ) {
      fail('approval', 'The leaf requires approval, and no approval of this exact action is present.');
    } else if (!key || key.alg !== approval['algorithm'] || !verifySig(approval['algorithm'], key.key, jcs(st), approval['signature'])) {
      fail('approval_signature', "The approval does not verify under the approving operator's bound key.");
    } else {
      const approvedAt = isStr(st['approvedAt']) ? Date.parse(st['approvedAt']) : Number.NaN;
      const expiresAt = isStr(st['expiresAt']) ? Date.parse(st['expiresAt']) : Number.NaN;
      if (!(approvedAt <= authorizedAt && authorizedAt < expiresAt)) {
        fail('approval_window', 'The action was not authorized while the approval was valid.');
      } else {
        approvedBy = text(st['operatorDid']);
      }
    }
  }

  if (failures.length > 0) return reject();
  return {
    verdict: 'ACCEPT',
    failures,
    established: {
      tenantId,
      receiptId,
      actionDigest,
      rootIssuer,
      delegators,
      actingAgent,
      approvedBy,
      algorithms: [...algorithms].sort(),
      purpose,
      statuses: reported,
      oldestStatusObservedAt: purpose === 'receipt' ? null : new Date(oldestStatus).toISOString(),
    },
  };
}
