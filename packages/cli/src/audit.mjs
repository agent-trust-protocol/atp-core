// Local audit trail: one JSON object per line in ~/.atp/audit.jsonl.
//
// Each entry carries `prev` (the previous entry's hash) and `hash` (SHA-256 of
// the entry's canonical JSON without hash/sig fields). When a local identity
// exists, `sig` is an Ed25519 signature over `hash` and `signer` is the signing
// public key; `pqSig` is an ML-DSA-65 (FIPS 204) signature over the same
// `hash` and `pqSigner` its public key. `sigAlg`, inside the hashed record,
// names the signatures the record must carry.
//
// Why two signatures: the trail is evidence that is read long after it is
// written. A trail signed only with Ed25519 can be rewritten by anyone who can
// later break that key. Verification therefore needs both signatures, needs
// both keys to be the ones the signing DID names, and treats a classical-only
// record after hybrid signing has started as a downgrade. The check is only
// as strong as the reader's knowledge of the DID: compare the reported signer
// with the one you expect, or pass it to `atp audit verify --expect-did`.
// Records written by CLI 0.2.1 and earlier are Ed25519 only; they still
// verify and are reported as not post-quantum signed.
//
// What this proves: an unsigned chain only detects accidental corruption or a
// careless edit; anyone who can write the file can recompute every hash. A
// signed chain additionally detects edits by anyone without the identity's
// secret key. Neither prevents deleting the file or truncating its tail.
//
// Key custody: the signing key lives in ~/.atp/identity.json, owned by the
// same OS user as the agent being audited. The guard denies Claude Code's file
// tools access to ATP home, but a shell command the user approves (or a
// profile that allows shell) runs as that user and can read the key. So a
// valid signature shows the entry was written by someone holding this user's
// key, not that the guarded agent could not have written it. Verification
// reports this as keyCustody "same-user". Isolating the key needs a signer
// running under a different OS identity (Shield-1).
//
// Entry kinds: "decision" records ATP's authorization decision before a tool
// call (allow means ATP deferred to the runtime, not that anything ran);
// "outcome" records what the runtime later reported (PostToolUse /
// PostToolUseFailure), linked by toolUseId. Entries without a kind predate
// this split and are decisions.
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ensureHome, paths } from './home.mjs';
import { HYBRID_SIG_ALG, didNamesKeys, identitySigAlg, signWithIdentity, verifyIdentitySignature, verifyPqSignature } from './identity.mjs';

const GENESIS = 'genesis';

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 over the record itself; signature metadata (did, signer, sig) and the hash are excluded. */
export function entryHash(entry) {
  const { hash, sig, signer, did, pqSig, pqSigner, ...body } = entry;
  return createHash('sha256').update(canonical(body)).digest('hex');
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Exclusive lock so concurrent hook processes cannot fork the chain. */
async function withLock(fn) {
  ensureHome();
  const lock = paths.auditLock();
  const deadline = Date.now() + 5000;
  let fd;
  for (;;) {
    try {
      fd = openSync(lock, 'wx', 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10000) unlinkSync(lock); // stale lock from a crashed process
      } catch { /* raced with another process */ }
      if (Date.now() > deadline) throw new Error('timed out waiting for the audit lock');
      sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    closeSync(fd);
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
}

export function readEntries() {
  const file = paths.audit();
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      return { __invalid: true, line: index + 1 };
    }
  });
}

function lastHash() {
  const entries = readEntries();
  const last = entries[entries.length - 1];
  return last && !last.__invalid ? last.hash : GENESIS;
}

/**
 * Append a decision record under the lock, signing its hash with the local
 * identity when one exists. Returns the stored entry.
 */
export async function recordDecision(record) {
  return withLock(async () => {
    const entry = { v: 1, ts: new Date().toISOString(), ...record, prev: lastHash() };
    const sigAlg = identitySigAlg();
    if (sigAlg === HYBRID_SIG_ALG) entry.sigAlg = sigAlg;
    entry.hash = entryHash(entry);
    const signature = await signWithIdentity(entry.hash);
    if (signature) {
      if (sigAlg === HYBRID_SIG_ALG && !signature.pqSig) throw new Error('the identity changed while signing; the record was not written');
      entry.did = signature.did;
      entry.signer = signature.signer;
      entry.sig = signature.sig;
      if (signature.pqSig) {
        entry.pqSigner = signature.pqSigner;
        entry.pqSig = signature.pqSig;
      }
    }
    appendFileSync(paths.audit(), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return entry;
  });
}

/**
 * Verify the whole chain and every signature.
 *
 * requirePq: fail unless every record carries a valid ML-DSA-65 signature.
 * expectDid: fail unless every signed record was signed by this DID.
 */
export async function verifyAudit({ requirePq = false, expectDid = null } = {}) {
  const entries = readEntries();
  const problems = [];
  let prev = GENESIS;
  let signed = 0;
  let pqSigned = 0;
  let outcomes = 0;
  let hybridStarted = false;
  const signerDids = new Set();
  for (const [index, entry] of entries.entries()) {
    const line = index + 1;
    if (entry.__invalid) { problems.push(`line ${line}: not valid JSON`); prev = null; continue; }
    if (prev !== null && entry.prev !== prev) problems.push(`line ${line}: chain broken (prev does not match line ${line - 1})`);
    if (entryHash(entry) !== entry.hash) problems.push(`line ${line}: content does not match its hash`);
    let classicalOk = false;
    if (entry.sig) {
      classicalOk = await verifyIdentitySignature(entry.hash, entry.signer, entry.sig);
      if (classicalOk) signed += 1;
      else problems.push(`line ${line}: invalid signature`);
      if (entry.did) signerDids.add(entry.did);
      if (expectDid && entry.did !== expectDid) problems.push(`line ${line}: signed by ${entry.did ?? 'an unnamed signer'}, expected ${expectDid}`);
    }
    const hybrid = entry.sigAlg === HYBRID_SIG_ALG || entry.pqSig !== undefined || entry.pqSigner !== undefined;
    if (hybrid) {
      hybridStarted = true;
      if (entry.sigAlg !== HYBRID_SIG_ALG) problems.push(`line ${line}: carries an ML-DSA-65 signature its record does not declare`);
      else if (!entry.sig || !entry.pqSig || !entry.pqSigner) problems.push(`line ${line}: declares ${HYBRID_SIG_ALG} but the ${entry.sig ? 'ML-DSA-65' : 'Ed25519'} signature is missing`);
      else if (!verifyPqSignature(entry.hash, entry.pqSigner, entry.pqSig)) problems.push(`line ${line}: invalid ML-DSA-65 signature`);
      else if (!didNamesKeys(entry.did, entry.signer, entry.pqSigner)) problems.push(`line ${line}: the signing keys are not the ones its DID names`);
      else if (classicalOk) pqSigned += 1;
    } else {
      if (hybridStarted) problems.push(`line ${line}: downgrade: no ML-DSA-65 signature after hybrid signing had started`);
      else if (requirePq) problems.push(`line ${line}: no ML-DSA-65 signature`);
    }
    if (entry.kind === 'outcome') outcomes += 1;
    prev = entry.hash;
  }
  return {
    ok: problems.length === 0,
    entries: entries.length,
    decisions: entries.length - outcomes - entries.filter((e) => e.__invalid).length,
    outcomes,
    signed,
    unsigned: entries.length - signed,
    pqSigned,
    postQuantum: entries.length > 0 && pqSigned === entries.length ? 'all' : pqSigned > 0 ? 'partial' : 'none',
    signerDids: [...signerDids],
    // 'service' only when every entry was written by the ATP service from its own account.
    keyCustody: entries.length > 0 && entries.every((e) => !e.__invalid && e.custody === 'service') ? 'service' : 'same-user',
    problems,
  };
}
