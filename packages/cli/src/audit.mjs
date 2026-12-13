// Local audit trail: one JSON object per line in ~/.atp/audit.jsonl.
//
// Each entry carries `prev` (the previous entry's hash) and `hash` (SHA-256 of
// the entry's canonical JSON without hash/sig fields). When a local identity
// exists, `sig` is an Ed25519 signature over `hash` and `signer` is the signing
// public key; `pqSig` is an ML-DSA-65 (FIPS 204) signature over the same
// `hash` and `pqSigner` its public key. `sigAlg`, inside the hashed record,
// names the signatures the record must carry.
//
// An identity that has added an ML-DSA-87 key (`atp identity add-key
// ml-dsa-87`) signs every record a third time: `pq87Sig` is an ML-DSA-87
// signature over the same `hash`, and `sigAlg` becomes
// 'Ed25519+ML-DSA-65+ML-DSA-87'. The did:atp identifier names only the first
// two keys, so the third is vouched for by a key statement those two keys
// sign (key-statement.mjs). The statement is about 8 KB, so it is not
// repeated: every such record carries `pq87Stmt`, the statement's SHA-256,
// inside the hashed record, and the full statement (`keyStatement`, also
// inside the hashed record) appears in the first three-signature record after
// any record that does not carry the same reference: the first one in the
// trail, the first after the key was added, and the first after a torn line.
// A reference therefore always has its statement earlier in the same trail,
// and the trail verifies with nothing but itself. The record does not carry
// the ML-DSA-87 public key separately; the statement holds it.
// Verification of such a record needs all three signatures, needs the
// statement to be valid for the record's own DID, and treats a later record
// from the same identity with fewer signatures, or under another ML-DSA-87
// key, as a failure.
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
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ensureHome, paths } from './home.mjs';
import { canonical } from './canonical.mjs';
import { HYBRID_SIG_ALG, TRIPLE_SIG_ALG, didNamesClassicalKey, didNamesKeys, identityKeyStatement, identitySigAlg, signWithIdentity, verifyIdentitySignature, verifyPqSignature } from './identity.mjs';
import { FINGERPRINT_PATTERN, ML_DSA_87, keyStatementHash, keyStatementProblem, mlDsa87Fingerprint, verifyMlDsa87Signature } from './key-statement.mjs';

const GENESIS = 'genesis';

/** SHA-256 over the record itself; signature metadata (did, signer, sig and the post-quantum signatures) and the hash are excluded. */
export function entryHash(entry) {
  const { hash, sig, signer, did, pqSig, pqSigner, pq87Sig, ...body } = entry;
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

// The last readable record (its hash, and the key statement it refers to), found by reading the file backwards
// from its end in blocks. The cost of appending therefore does not grow with
// the length of the trail. A torn or unreadable line (a write cut short by a
// full disk, say) is skipped rather than treated as an empty trail, so the
// next record still chains to real history and never restarts at genesis.
const TAIL_BLOCK = 64 * 1024;
let lastHashBytesRead = 0;

function lastHash() { return lastRecord().hash; }

function lastRecord() {
  const none = { hash: GENESIS, pq87Stmt: undefined };
  const file = paths.audit();
  lastHashBytesRead = 0;
  if (!existsSync(file)) return none;
  const fd = openSync(file, 'r');
  try {
    let position = statSync(file).size;
    let carry = Buffer.alloc(0); // bytes of a line whose start has not been read yet
    while (position > 0) {
      const length = Math.min(TAIL_BLOCK, position);
      position -= length;
      const block = Buffer.alloc(length);
      readSync(fd, block, 0, length, position);
      lastHashBytesRead += length;
      const data = Buffer.concat([block, carry]);
      const lines = data.toString('utf8').split('\n');
      // lines[0] may be the tail of a line that starts before this block, unless this is the start of the file.
      const firstComplete = position === 0 ? 0 : 1;
      for (let i = lines.length - 1; i >= firstComplete; i -= 1) {
        if (!lines[i]) continue;
        try {
          const entry = JSON.parse(lines[i]);
          if (entry && typeof entry.hash === 'string') return { hash: entry.hash, pq87Stmt: entry.pq87Stmt };
        } catch { /* unreadable line: keep looking backwards */ }
      }
      carry = position === 0 ? Buffer.alloc(0) : Buffer.from(lines[0], 'utf8');
    }
    return none;
  } finally {
    closeSync(fd);
  }
}

/** Test hooks: the last hash as an append would see it, and how many bytes finding it took. */
export function lastHashForTest() { return lastHash(); }
export function bytesReadForLastHash() { return lastHashBytesRead; }

/**
 * No string in a record may exceed this many characters. What is recorded is
 * chosen partly by whoever asks for a decision; without a bound, one caller
 * could grow the trail, and the cost of every later read, at will.
 */
export const MAX_FIELD_CHARS = 512;

function bounded(value, depth = 0) {
  if (typeof value === 'string') {
    return value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS)}…[truncated ${value.length - MAX_FIELD_CHARS} chars]` : value;
  }
  if (depth > 6) return '[truncated: too deep]';
  if (Array.isArray(value)) return value.slice(0, 64).map((v) => bounded(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 64).map(([k, v]) => [bounded(k), bounded(v, depth + 1)]));
  }
  return value;
}

/** True when the trail exists, is not empty and does not end with a newline: the last write was cut short. */
function endsMidLine() {
  const file = paths.audit();
  if (!existsSync(file)) return false;
  const size = statSync(file).size;
  if (size === 0) return false;
  const fd = openSync(file, 'r');
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Append a decision record under the lock, signing its hash with the local
 * identity when one exists. Returns the stored entry.
 */
export async function recordDecision(record) {
  return withLock(async () => {
    const last = lastRecord();
    const entry = { v: 1, ts: new Date().toISOString(), ...bounded(record), prev: last.hash };
    const sigAlg = identitySigAlg();
    if (sigAlg === HYBRID_SIG_ALG || sigAlg === TRIPLE_SIG_ALG) entry.sigAlg = sigAlg;
    if (sigAlg === TRIPLE_SIG_ALG) {
      const vouch = identityKeyStatement();
      if (!vouch) throw new Error('the identity changed while signing; the record was not written');
      entry.pq87Stmt = vouch.hash;
      // The full statement goes in whenever the record before this one does not already refer to it.
      if (last.pq87Stmt !== vouch.hash) entry.keyStatement = vouch.statement;
    }
    entry.hash = entryHash(entry);
    const signature = await signWithIdentity(entry.hash);
    if (signature) {
      if (sigAlg !== 'Ed25519' && !signature.pqSig) throw new Error('the identity changed while signing; the record was not written');
      if ((sigAlg === TRIPLE_SIG_ALG) !== (signature.pq87Sig !== undefined) || signature.pq87Stmt !== entry.pq87Stmt) throw new Error('the identity changed while signing; the record was not written');
      entry.did = signature.did;
      entry.signer = signature.signer;
      entry.sig = signature.sig;
      if (signature.pqSig) {
        entry.pqSigner = signature.pqSigner;
        entry.pqSig = signature.pqSig;
      }
      if (signature.pq87Sig) entry.pq87Sig = signature.pq87Sig;
    }
    // Close a torn line first so this record is never glued onto it.
    appendFileSync(paths.audit(), `${endsMidLine() ? '\n' : ''}${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return entry;
  });
}

/**
 * Verify the whole chain and every signature.
 *
 * requirePq: fail unless every record carries a valid ML-DSA-65 signature.
 * expectDid: fail unless every signed record was signed by this DID.
 * requireMlDsa87: fail unless every record carries a valid ML-DSA-87 signature.
 * expectMlDsa87: fail unless every record carries a valid ML-DSA-87 signature
 *   under the key with this fingerprint (SHA-256 of the public key, base64url).
 *   This is the only check here that does not rest on Ed25519 and ML-DSA-65.
 */
export async function verifyAudit({ requirePq = false, expectDid = null, requireMlDsa87 = false, expectMlDsa87 = null } = {}) {
  if (expectMlDsa87 !== null && !FINGERPRINT_PATTERN.test(String(expectMlDsa87))) throw new Error(`--expect-ml-dsa-87 needs an ${ML_DSA_87} key fingerprint (43 base64url characters, as atp identity prints it)`);
  const entries = readEntries();
  const problems = [];
  let prev = GENESIS;
  let signed = 0;
  let pqSigned = 0;
  let outcomes = 0;
  let hybridStarted = false;
  let pq87Signed = 0;
  const statements = new Map(); // statement hash -> valid key statement seen so far in this trail
  // The identity's two DID-named public keys -> fingerprint of the ML-DSA-87 key it first signed with in this trail.
  // Keyed by the keys themselves, not by the DID text: the DID's name part can be re-spelled without changing
  // the keys, and the rules below must follow the signer, not the spelling.
  const pq87KeyOf = new Map();
  const signerKeys = (e) => (typeof e.signer === 'string' && typeof e.pqSigner === 'string' ? `${e.signer}|${e.pqSigner}` : undefined);
  const signerDids = new Set();
  for (const [index, entry] of entries.entries()) {
    const line = index + 1;
    // An unreadable line is reported and skipped; the next record must still chain to the last readable one.
    if (entry.__invalid) { problems.push(`line ${line}: not valid JSON`); continue; }
    if (entry.prev !== prev) problems.push(`line ${line}: chain broken (prev does not match the last readable record)`);
    if (entryHash(entry) !== entry.hash) problems.push(`line ${line}: content does not match its hash`);
    let classicalOk = false;
    if (entry.sig) {
      classicalOk = await verifyIdentitySignature(entry.hash, entry.signer, entry.sig);
      if (classicalOk) signed += 1;
      else problems.push(`line ${line}: invalid signature`);
      if (entry.did) signerDids.add(entry.did);
      if (expectDid && entry.did !== expectDid) problems.push(`line ${line}: signed by ${entry.did ?? 'an unnamed signer'}, expected ${expectDid}`);      if (entry.did && didNamesClassicalKey(entry.did, entry.signer) === false) problems.push(`line ${line}: the Ed25519 signing key is not the one its DID names`);
    } else if (expectDid) {
      problems.push(`line ${line}: unsigned, expected a record signed by ${expectDid}`);
    }
    const declares87 = entry.sigAlg === TRIPLE_SIG_ALG;
    const hybrid = entry.sigAlg === HYBRID_SIG_ALG || declares87 || entry.pqSig !== undefined || entry.pqSigner !== undefined;
    let hybridOk = false; // both DID-named keys signed this record
    if (hybrid) {
      hybridStarted = true;
      if (entry.sigAlg !== HYBRID_SIG_ALG && !declares87) problems.push(`line ${line}: carries an ML-DSA-65 signature its record does not declare`);
      else if (!entry.sig || !entry.pqSig || !entry.pqSigner) problems.push(`line ${line}: declares ${entry.sigAlg} but the ${entry.sig ? 'ML-DSA-65' : 'Ed25519'} signature is missing`);
      else if (!verifyPqSignature(entry.hash, entry.pqSigner, entry.pqSig)) problems.push(`line ${line}: invalid ML-DSA-65 signature`);
      else if (!didNamesKeys(entry.did, entry.signer, entry.pqSigner)) problems.push(`line ${line}: the signing keys are not the ones its DID names`);
      else if (classicalOk) { pqSigned += 1; hybridOk = true; }
    } else {
      if (hybridStarted) problems.push(`line ${line}: downgrade: no ML-DSA-65 signature after hybrid signing had started`);
      else if (requirePq) problems.push(`line ${line}: no ML-DSA-65 signature`);
    }
    // The third signature. The ML-DSA-87 key is not named by the DID, so it counts only when a key
    // statement signed by both DID-named keys vouches for it, and that statement is in this trail.
    const has87 = declares87 || entry.pq87Sig !== undefined || entry.pq87Stmt !== undefined || entry.keyStatement !== undefined;
    let pq87Fingerprint = null; // set only when this record's ML-DSA-87 signature is fully valid
    if (has87) {
      if (!declares87) problems.push(`line ${line}: carries ${ML_DSA_87} material its record does not declare`);
      else if (typeof entry.pq87Sig !== 'string' || typeof entry.pq87Stmt !== 'string') problems.push(`line ${line}: declares ${TRIPLE_SIG_ALG} but the ${ML_DSA_87} ${typeof entry.pq87Sig !== 'string' ? 'signature' : 'key statement reference'} is missing`);
      else if (hybridOk) { // otherwise the record has already failed above, and its keys cannot vouch for anything
        let statementProblem = null;
        if (entry.keyStatement !== undefined) {
          statementProblem = keyStatementHash(entry.keyStatement) !== entry.pq87Stmt
            ? 'it is not the statement the record refers to'
            : await keyStatementProblem(entry.keyStatement, { did: entry.did, signer: entry.signer, pqSigner: entry.pqSigner });
          if (statementProblem === null) statements.set(entry.pq87Stmt, entry.keyStatement);
        }
        const statement = statements.get(entry.pq87Stmt);
        if (statementProblem !== null) problems.push(`line ${line}: invalid key statement for the ${ML_DSA_87} key: ${statementProblem}`);
        else if (!statement) problems.push(`line ${line}: no key statement for its ${ML_DSA_87} key at or before this record`);
        else if (statement.did !== entry.did) problems.push(`line ${line}: the key statement it refers to was made for another identity`);
        else if (!verifyMlDsa87Signature(entry.hash, statement.publicKey, entry.pq87Sig)) problems.push(`line ${line}: invalid ${ML_DSA_87} signature`);
        else {
          const fingerprint = mlDsa87Fingerprint(statement.publicKey);
          const first = pq87KeyOf.get(signerKeys(entry));
          if (first !== undefined && first !== fingerprint) problems.push(`line ${line}: a second ${ML_DSA_87} key (${fingerprint}) for an identity that already signed with ${first}`);
          else {
            pq87KeyOf.set(signerKeys(entry), fingerprint);
            pq87Fingerprint = fingerprint;
            pq87Signed += 1;
          }
        }
      }
    } else if (signerKeys(entry) !== undefined && pq87KeyOf.has(signerKeys(entry))) {
      problems.push(`line ${line}: downgrade: no ${ML_DSA_87} signature from an identity that had started signing with one`);
    } else if (requireMlDsa87 || expectMlDsa87) {
      problems.push(`line ${line}: no ${ML_DSA_87} signature`);
    }
    if (expectMlDsa87 && pq87Fingerprint !== null && pq87Fingerprint !== expectMlDsa87) problems.push(`line ${line}: signed with ${ML_DSA_87} key ${pq87Fingerprint}, expected ${expectMlDsa87}`);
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
    pq87Signed,
    mlDsa87: entries.length > 0 && pq87Signed === entries.length ? 'all' : pq87Signed > 0 ? 'partial' : 'none',
    pq87Fingerprints: [...new Set(pq87KeyOf.values())],
    signerDids: [...signerDids],
    // 'service' only when every entry was written by the ATP service from its own account.
    keyCustody: entries.length > 0 && entries.every((e) => !e.__invalid && e.custody === 'service') ? 'service' : 'same-user',
    problems,
  };
}
