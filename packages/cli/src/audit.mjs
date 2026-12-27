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
// The end of the trail: a shorter chain is still a valid chain, so cutting records
// off the end cannot be seen in the trail alone. Each record therefore carries its
// position (`seq`), and after every append a signed end receipt (audit.head.json,
// "atp.audit-head.v1") states how many records there are and the hash of the last.
// Verification fails when the trail is shorter than its receipt says, or when a
// numbered trail has no receipt. This catches a cut made by anyone who cannot sign
// a new receipt. It does not catch someone holding this user's files who puts back
// an older trail together with the older receipt that matched it, nor a cut back
// to before records were numbered with the receipt deleted. Seeing those needs a
// copy of a receipt kept where that person cannot change it: `atp audit head`
// prints one, and `atp audit verify --witness <file>` checks the trail against it.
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
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { ensureHome, paths, writeJson } from './home.mjs';
import { canonical } from './canonical.mjs';
import { HYBRID_SIG_ALG, TRIPLE_SIG_ALG, didNamesClassicalKey, didNamesKeys, identityKeyStatement, identitySigAlg, signWithIdentity, verifyIdentitySignature, verifyPqSignature } from './identity.mjs';
import { FINGERPRINT_PATTERN, ML_DSA_87, keyStatementHash, keyStatementProblem, mlDsa87Fingerprint, verifyMlDsa87Signature } from './key-statement.mjs';

const GENESIS = 'genesis';

/**
 * "sha256:<hex>" over the canonical JSON of a value. Used to tie a decision
 * record to the exact tool input it was about without storing the input, which
 * may hold secrets or file contents. Anyone holding the input can recompute it.
 */
export function digestOf(value) {
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
}

/** True when a did:atp identifier ends with a pq1_ fingerprint, i.e. names an ML-DSA-65 key. */
function namesPqKey(did) {
  const parts = String(did).split(':');
  return parts.length >= 3 && parts[parts.length - 1].startsWith('pq1_') && parts[parts.length - 2].startsWith('e1_');
}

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

const READ_BLOCK = 1024 * 1024;
let verifyMaxBuffered = 0;

/**
 * Yield the trail one record at a time without ever holding the whole file:
 * `{ line, entry }`, where an unreadable line gives `entry.__invalid`. A trail
 * can outgrow what a single string can hold, so verification must not read it
 * in one piece.
 */
function* eachEntry(blockBytes = READ_BLOCK) {
  const file = paths.audit();
  verifyMaxBuffered = 0;
  if (!existsSync(file)) return;
  const fd = openSync(file, 'r');
  try {
    const block = Buffer.alloc(Math.max(1, blockBytes));
    let pending = [];
    let pendingBytes = 0;
    let line = 0;
    const emit = (buffer) => {
      const text = buffer.toString('utf8');
      if (!text) return null;
      line += 1;
      try {
        const entry = JSON.parse(text);
        // A record is an object. Anything else on a line is not a record.
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { line, entry: { __invalid: true, line } };
        // The writer stores exactly JSON.stringify(record). A line that parses to the same record
        // but is not that text (a shadowed duplicate key, added whitespace) is not what was written.
        if (JSON.stringify(entry) !== text) return { line, entry: { __invalid: true, __reason: 'not in the stored form the writer produces', line } };
        return { line, entry };
      } catch { return { line, entry: { __invalid: true, line } }; }
    };
    for (;;) {
      const read = readSync(fd, block, 0, block.length, null);
      if (read === 0) break;
      let start = 0;
      for (let i = 0; i < read; i += 1) {
        if (block[i] !== 0x0a) continue;
        pending.push(Buffer.from(block.subarray(start, i)));
        const item = emit(Buffer.concat(pending));
        pending = []; pendingBytes = 0; start = i + 1;
        if (item) yield item;
      }
      if (start < read) { pending.push(Buffer.from(block.subarray(start, read))); pendingBytes += read - start; }
      if (pendingBytes > verifyMaxBuffered) verifyMaxBuffered = pendingBytes;
    }
    if (pending.length) { const item = emit(Buffer.concat(pending)); if (item) yield item; }
  } finally {
    closeSync(fd);
  }
}

/** Test hook: the most bytes of unfinished line held at once during the last streamed read. */
export function maxBufferedForVerify() { return verifyMaxBuffered; }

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
  const none = { hash: GENESIS, pq87Stmt: undefined, seq: undefined };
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
          if (entry && typeof entry.hash === 'string') return { hash: entry.hash, pq87Stmt: entry.pq87Stmt, seq: entry.seq };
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

/**
 * The whole of a record, signatures aside, may hold at most this many
 * characters of caller-influenced text. A per-string limit alone is not a
 * bound: many short strings in a wide, deep structure add up.
 */
export const MAX_RECORD_CHARS = 8192;

function bounded(value, depth = 0, budget = { left: MAX_RECORD_CHARS }) {
  if (typeof value === 'string') {
    const cut = value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS)}…[truncated ${value.length - MAX_FIELD_CHARS} chars]` : value;
    if (cut.length > budget.left) { budget.left = 0; return '[truncated: record too large]'; }
    budget.left -= cut.length;
    return cut;
  }
  if (depth > 6) return '[truncated: too deep]';
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value.slice(0, 64)) { if (budget.left <= 0) { out.push('[truncated: record too large]'); break; } budget.left -= 1; out.push(bounded(item, depth + 1, budget)); }
    return out;
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 64)) {
      if (budget.left <= 0) { out['[truncated]'] = 'record too large'; break; }
      out[bounded(key, depth + 1, budget)] = bounded(item, depth + 1, budget);
    }
    return out;
  }
  return value;
}

/** A failed append. `rolledBack` says whether the trail is back to the length it had before. */
export class AuditAppendError extends Error {
  constructor(message, { cause, rolledBack }) {
    super(message, { cause });
    this.name = 'AuditAppendError';
    this.rolledBack = rolledBack;
  }
}

/**
 * Take back whatever a failed append left behind: cut the file to the length
 * it had before, but only if everything after that point is bytes of the line
 * this process was writing. If something else is there (another writer took
 * over a stale lock and appended), nothing is cut, because cutting would
 * remove a record that is not ours. Returns true when the file is back to
 * `before` bytes.
 */
function rollBack(fd, before, line, truncate) {
  try {
    const extra = fstatSync(fd).size - before;
    if (extra === 0) return true;
    if (extra < 0 || extra > line.length) return false;
    const found = Buffer.alloc(extra);
    let got = 0;
    while (got < extra) {
      const n = readSync(fd, found, got, extra - got, before + got);
      if (n === 0) return false;
      got += n;
    }
    if (!found.equals(line.subarray(0, extra))) return false;
    truncate(fd, before);
    return fstatSync(fd).size === before;
  } catch {
    return false;
  }
}

/**
 * Append one record line so that it is in the trail whole or not at all, as
 * far as one process can arrange that on a POSIX filesystem:
 *   - the line goes out in a single write() on a descriptor opened for append;
 *   - a write that fails, or stores fewer bytes than the line has (a full
 *     disk, a file-size limit), is undone by cutting the file back to its
 *     previous length, and the error is thrown to the caller;
 *   - a line that was stored is flushed to the device (fsync) before this
 *     returns; if the flush fails the line is taken back the same way.
 * If the cut itself fails, the torn line stays; the next append closes it and
 * verification reports it (the behaviour before this function existed).
 * Must be called with the audit lock held. `io` replaces write, truncate and
 * fsync in tests only.
 */
function appendWhole(file, text, io = {}) {
  const write = io.write ?? writeSync;
  const truncate = io.truncate ?? ftruncateSync;
  const sync = io.fsync ?? fsyncSync;
  const created = !existsSync(file);
  const fd = openSync(file, 'a+', 0o600);
  try {
    const before = fstatSync(fd).size;
    // Close a torn line first so this record is never glued onto it.
    let torn = false;
    if (before > 0) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, before - 1);
      torn = last[0] !== 0x0a;
    }
    const line = Buffer.from(`${torn ? '\n' : ''}${text}\n`, 'utf8');
    let stage = 'write';
    try {
      const written = write(fd, line, 0, line.length);
      if (written !== line.length) throw new Error(`short write: ${written} of ${line.length} bytes were stored`);
      stage = 'flush';
      sync(fd);
    } catch (cause) {
      const rolledBack = rollBack(fd, before, line, truncate);
      throw new AuditAppendError(
        `audit ${stage} failed (${cause.code ?? cause.message}); ${rolledBack ? 'the record was not written' : 'the record could not be removed and the trail may end in a partial or unflushed line'}`,
        { cause, rolledBack },
      );
    }
  } finally {
    closeSync(fd);
  }
  if (created) {
    // A new file is only durable once its directory entry is; not every filesystem lets a directory be flushed.
    try {
      const dir = openSync(dirname(file), 'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch { /* best effort */ }
  }
}

/** The end receipt's format name. Also the first line of what is signed, so a receipt's signature is never a record's. */
export const HEAD_TYPE = 'atp.audit-head.v1';
const validSeq = (n) => Number.isSafeInteger(n) && n >= 1;

/** What a receipt's signatures are made over: its type, a line break, then its canonical body. */
function headDigest({ type, count, head, ts }) {
  return createHash('sha256').update(`${HEAD_TYPE}\n${canonical({ type, count, head, ts })}`).digest('hex');
}

/** How many readable records the trail holds. Read once, when a trail written before records were numbered gets its first numbered record. */
function countReadable() {
  let n = 0;
  for (const { entry } of eachEntry()) if (!entry.__invalid) n += 1;
  return n;
}

/** Write the signed end receipt for the record just appended. Must be called with the audit lock held. */
async function writeHead(entry) {
  const receipt = { type: HEAD_TYPE, count: entry.seq, head: entry.hash, ts: entry.ts };
  const signature = await signWithIdentity(headDigest(receipt));
  if (signature) {
    receipt.did = signature.did;
    receipt.signer = signature.signer;
    receipt.sig = signature.sig;
    if (signature.pqSig) { receipt.pqSigner = signature.pqSigner; receipt.pqSig = signature.pqSig; }
  }
  writeJson(paths.auditHead(), receipt, 0o600);
  return receipt;
}

/** The stored end receipt: the object, `null` when there is none, or `{ __invalid: true }` when the file cannot be read as one. */
export function readHead(file = paths.auditHead()) {
  if (!existsSync(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : { __invalid: true };
  } catch { return { __invalid: true }; }
}

/** Problems with a receipt taken by itself (shape and signatures), or [] when it is sound. `signed` says whether it carries signatures. */
export async function receiptProblems(receipt) {
  if (!receipt || receipt.__invalid) return { problems: ['it cannot be read'], signed: false };
  if (receipt.type !== HEAD_TYPE) return { problems: [`it is not an ${HEAD_TYPE} receipt`], signed: false };
  if (!validSeq(receipt.count) || typeof receipt.head !== 'string' || typeof receipt.ts !== 'string') return { problems: ['it is malformed'], signed: false };
  const wrongType = ['did', 'signer', 'sig', 'pqSigner', 'pqSig'].find((k) => receipt[k] !== undefined && typeof receipt[k] !== 'string');
  if (wrongType) return { problems: [`it is malformed (${wrongType} is not text)`], signed: false };
  if (receipt.sig === undefined) {
    return { problems: receipt.signer !== undefined || receipt.pqSig !== undefined || receipt.pqSigner !== undefined ? ['it names a signer but carries no Ed25519 signature'] : [], signed: false };
  }
  const problems = [];
  const digest = headDigest(receipt);
  if (typeof receipt.signer !== 'string' || !(await verifyIdentitySignature(digest, receipt.signer, receipt.sig).catch(() => false))) problems.push('its signature is invalid');
  else if (receipt.pqSig !== undefined || receipt.pqSigner !== undefined) {
    if (!receipt.pqSig || !receipt.pqSigner || !verifyPqSignature(digest, receipt.pqSigner, receipt.pqSig)) problems.push('its ML-DSA-65 signature is invalid');
    else if (!didNamesKeys(receipt.did, receipt.signer, receipt.pqSigner)) problems.push('its signing keys are not the ones its DID names');
  } else if (receipt.did && didNamesClassicalKey(receipt.did, receipt.signer) === false) problems.push('its Ed25519 signing key is not the one its DID names');
  return { problems, signed: true };
}

/**
 * Append a decision record under the lock, signing its hash with the local
 * identity when one exists. Returns the stored entry. Rejects, leaving the
 * trail as it was, when the record could not be stored whole (see
 * appendWhole). `testIo` is for tests only: stand-ins for write, truncate
 * and fsync.
 */
export async function recordDecision(record, testIo = undefined) {
  return withLock(async () => {
    const last = lastRecord();
    // Each record states its position, so the end receipt can say how many there are. A trail written
    // before records were numbered is counted once, here, when it gets its first numbered record.
    const seq = (validSeq(last.seq) ? last.seq : countReadable()) + 1;
    const entry = { v: 1, ts: new Date().toISOString(), ...bounded(record), prev: last.hash, seq };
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
    // The service never writes a record it cannot sign: an unsigned record in its trail would prove nothing.
    if (record.custody === 'service' && !signature) throw new Error('the ATP service has no signing identity; refusing to write an unsigned record');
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
    appendWhole(paths.audit(), JSON.stringify(entry), testIo);
    // The record is stored. If its receipt cannot be written the caller is told, so a guard blocks the
    // call; the trail is then one record ahead of its receipt, which the next append puts right.
    try { await (testIo?.head ?? writeHead)(entry); }
    catch (cause) { throw new AuditAppendError(`the record was written but its end receipt could not be (${cause.code ?? cause.message})`, { cause, rolledBack: false }); }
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
export async function verifyAudit({ requirePq = false, expectDid = null, requireMlDsa87 = false, expectMlDsa87 = null, witness = undefined, blockBytes } = {}) {
  if (expectMlDsa87 !== null && !FINGERPRINT_PATTERN.test(String(expectMlDsa87))) throw new Error(`--expect-ml-dsa-87 needs an ${ML_DSA_87} key fingerprint (43 base64url characters, as atp identity prints it)`);
  const problems = [];
  let total = 0;
  let invalid = 0;
  let allService = true;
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
  // An identity whose DID names an ML-DSA-65 key signs every record with it. Expecting such a DID
  // therefore expects that signature on every record, as --require-pq does: without this, someone
  // holding only the Ed25519 key could rewrite the whole trail as classical-only records under it.
  const requirePqForDid = requirePq || (expectDid !== null && namesPqKey(expectDid));
  // The end of the trail. `receipts` are the stored end receipt and, when given, one kept elsewhere
  // (a witness). Each names a record by position; that record is noted as the trail is read.
  let readable = 0;
  let seqStarted = false;
  let prevSeq = 0;
  let lastKeys = null; // signing keys of the last readable record
  const stored = readHead();
  const receipts = [['the end receipt', stored], ...(witness === undefined ? [] : [['the witnessed receipt', witness]])];
  const named = new Map(); // position -> { hash, signer, pqSigner } of the record a receipt names
  const wanted = new Set(receipts.map(([, r]) => (r && validSeq(r.count) ? r.count : null)).filter((n) => n !== null));
  for (const { line, entry } of eachEntry(blockBytes)) {
    total += 1;
    // An unreadable line is reported and skipped; the next record must still chain to the last readable one.
    if (entry.__invalid) { invalid += 1; allService = false; problems.push(`line ${line}: ${entry.__reason ?? 'not valid JSON'}`); continue; }
    readable += 1;
    // Fields the checks below read as text must be text. A record that says otherwise is reported and skipped,
    // so one malformed line can never stop the rest of the trail being checked.
    const wrongType = ['hash', 'prev', 'sig', 'signer', 'pqSig', 'pqSigner', 'did', 'sigAlg'].find((k) => entry[k] !== undefined && typeof entry[k] !== 'string');
    if (entry.sig !== undefined && entry.signer === undefined) { invalid += 1; allService = false; problems.push(`line ${line}: malformed record (a signature with no signer)`); continue; }
    if (wrongType) { invalid += 1; allService = false; problems.push(`line ${line}: malformed record (${wrongType} is not text)`); continue; }
    // A record is only the service's if the service signed it: custody is a claim inside the record.
    if (entry.custody !== 'service' || !entry.sig) allService = false;
    if (entry.custody === 'service' && !entry.sig) problems.push(`line ${line}: unsigned, but claims the ATP service wrote it`);
    if (entry.prev !== prev) problems.push(`line ${line}: chain broken (prev does not match the last readable record)`);
    if (entryHash(entry) !== entry.hash) problems.push(`line ${line}: content does not match its hash`);
    let classicalOk = false;
    if (entry.sig) {
      classicalOk = await verifyIdentitySignature(entry.hash, entry.signer, entry.sig);
      if (classicalOk) signed += 1;
      else problems.push(`line ${line}: invalid signature`);
      if (entry.did) signerDids.add(entry.did);
      if (expectDid && entry.did !== expectDid) problems.push(`line ${line}: signed by ${entry.did ?? 'an unnamed signer'}, expected ${expectDid}`);
      const namesSigner = entry.did ? didNamesClassicalKey(entry.did, entry.signer) : null;
      if (namesSigner === false) problems.push(`line ${line}: the Ed25519 signing key is not the one its DID names`);
      // A DID that names no key says nothing about who signed: any key could have. --expect-did cannot rest on it.
      else if (expectDid && namesSigner !== true) problems.push(`line ${line}: its DID names no Ed25519 key, so the signer cannot be tied to ${expectDid}`);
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
      else if (requirePqForDid) problems.push(`line ${line}: no ML-DSA-65 signature`);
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
    if (entry.seq !== undefined) {
      if (!validSeq(entry.seq)) problems.push(`line ${line}: its position number is not a whole number`);
      else if (seqStarted && entry.seq !== prevSeq + 1) problems.push(`line ${line}: position ${entry.seq} does not follow ${prevSeq} (records are missing or out of order)`);
      else if (!seqStarted && entry.seq !== readable) problems.push(`line ${line}: says it is record ${entry.seq}, but it is record ${readable} of this trail`);
      if (validSeq(entry.seq)) { seqStarted = true; prevSeq = entry.seq; if (wanted.has(entry.seq)) named.set(entry.seq, { hash: entry.hash, signer: entry.signer, pqSigner: entry.pqSigner }); }
    } else if (seqStarted) {
      problems.push(`line ${line}: no position number after records had started carrying one`);
    }
    lastKeys = { signer: entry.signer, pqSigner: entry.pqSigner };
    if (entry.kind === 'outcome') outcomes += 1;
    prev = entry.hash;
  }
  const lastSeq = seqStarted ? prevSeq : 0;
  const head = { status: 'none', count: null, signed: false, behind: 0 };
  for (const [label, receipt] of receipts) {
    const isStored = label === 'the end receipt';
    if (receipt === null) {
      // No stored receipt. A trail whose records are numbered was written by a version that keeps one.
      if (seqStarted) { head.status = 'missing'; problems.push('the trail has no end receipt (audit.head.json), though its records are numbered: records may have been removed from the end and the receipt with them'); }
      continue;
    }
    const own = await receiptProblems(receipt);
    if (own.problems.length) {
      if (isStored) head.status = 'invalid';
      problems.push(...own.problems.map((problem) => `${label} cannot be relied on: ${problem}`));
      continue;
    }
    if (isStored) { head.count = receipt.count; head.signed = own.signed; }
    if (expectDid && receipt.did !== expectDid) problems.push(`${label} was signed by ${receipt.did ?? 'no one'}, expected ${expectDid}`);
    const record = named.get(receipt.count);
    // Tie the receipt to the trail's own signer: the record it names, or, when that record is gone, the last one left.
    const keys = record ?? lastKeys;
    if (keys && (keys.signer !== receipt.signer || keys.pqSigner !== receipt.pqSigner)) {
      if (isStored) head.status = 'invalid';
      problems.push(`${label} cannot be relied on: it was not signed with the keys that signed ${record ? 'the record it names' : 'this trail'}`);
      continue;
    }
    if (receipt.count > lastSeq) {
      if (isStored) head.status = 'ahead';
      const gone = receipt.count - lastSeq;
      problems.push(`${label} says the trail has ${receipt.count} records, but it ends at ${seqStarted ? `record ${lastSeq}` : total ? 'a record with no position number' : 'nothing'}: ${seqStarted ? `${gone} record${gone === 1 ? ' is' : 's are'}` : 'records are'} missing from the end`);
      continue;
    }
    if (!record || record.hash !== receipt.head) {
      if (isStored) head.status = 'mismatch';
      problems.push(`${label} does not match record ${receipt.count} of this trail`);
      continue;
    }
    if (!isStored) continue; // a witnessed receipt is usually older than the trail; that is what it is for
    head.behind = lastSeq - receipt.count;
    // One behind is what a crash between writing a record and its receipt leaves; the next append repairs it.
    if (head.behind > 1) { head.status = 'behind'; problems.push(`the end receipt is ${head.behind} records behind the trail: receipts have not been written for the most recent records`); }
    else head.status = 'matches';
  }
  return {
    ok: problems.length === 0,
    head,
    entries: total,
    decisions: total - outcomes - invalid,
    outcomes,
    signed,
    unsigned: total - signed,
    pqSigned,
    postQuantum: total > 0 && pqSigned === total ? 'all' : pqSigned > 0 ? 'partial' : 'none',
    pq87Signed,
    mlDsa87: total > 0 && pq87Signed === total ? 'all' : pq87Signed > 0 ? 'partial' : 'none',
    pq87Fingerprints: [...new Set(pq87KeyOf.values())],
    signerDids: [...signerDids],
    // 'service' only when every entry was written and signed by the ATP service from its own account.
    keyCustody: total > 0 && allService ? 'service' : 'same-user',
    problems,
  };
}
