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
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { ensureHome, paths } from './home.mjs';
import { HYBRID_SIG_ALG, didNamesClassicalKey, didNamesKeys, identitySigAlg, signWithIdentity, verifyIdentitySignature, verifyPqSignature } from './identity.mjs';

const GENESIS = 'genesis';

// Must agree with JSON.stringify about what is stored: a key whose value is
// undefined is not written to the file, so it must not be hashed either, and
// an undefined array element is stored as null. Otherwise a record could be
// written whose stored form no longer matches its own hash.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonical(v))).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * "sha256:<hex>" over the canonical JSON of a value. Used to tie a decision
 * record to the exact tool input it was about without storing the input, which
 * may hold secrets or file contents. Anyone holding the input can recompute it.
 */
export function digestOf(value) {
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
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

// The hash of the last readable record, found by reading the file backwards
// from its end in blocks. The cost of appending therefore does not grow with
// the length of the trail. A torn or unreadable line (a write cut short by a
// full disk, say) is skipped rather than treated as an empty trail, so the
// next record still chains to real history and never restarts at genesis.
const TAIL_BLOCK = 64 * 1024;
let lastHashBytesRead = 0;

function lastHash() {
  const file = paths.audit();
  lastHashBytesRead = 0;
  if (!existsSync(file)) return GENESIS;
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
          if (entry && typeof entry.hash === 'string') return entry.hash;
        } catch { /* unreadable line: keep looking backwards */ }
      }
      carry = position === 0 ? Buffer.alloc(0) : Buffer.from(lines[0], 'utf8');
    }
    return GENESIS;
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

/**
 * Append a decision record under the lock, signing its hash with the local
 * identity when one exists. Returns the stored entry. Rejects, leaving the
 * trail as it was, when the record could not be stored whole (see
 * appendWhole). `testIo` is for tests only: stand-ins for write, truncate
 * and fsync.
 */
export async function recordDecision(record, testIo = undefined) {
  return withLock(async () => {
    const entry = { v: 1, ts: new Date().toISOString(), ...bounded(record), prev: lastHash() };
    const sigAlg = identitySigAlg();
    if (sigAlg === HYBRID_SIG_ALG) entry.sigAlg = sigAlg;
    entry.hash = entryHash(entry);
    const signature = await signWithIdentity(entry.hash);
    // The service never writes a record it cannot sign: an unsigned record in its trail would prove nothing.
    if (record.custody === 'service' && !signature) throw new Error('the ATP service has no signing identity; refusing to write an unsigned record');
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
    appendWhole(paths.audit(), JSON.stringify(entry), testIo);
    return entry;
  });
}

/**
 * Verify the whole chain and every signature.
 *
 * requirePq: fail unless every record carries a valid ML-DSA-65 signature.
 * expectDid: fail unless every signed record was signed by this DID.
 */
export async function verifyAudit({ requirePq = false, expectDid = null, blockBytes } = {}) {
  const problems = [];
  let total = 0;
  let invalid = 0;
  let allService = true;
  let prev = GENESIS;
  let signed = 0;
  let pqSigned = 0;
  let outcomes = 0;
  let hybridStarted = false;
  const signerDids = new Set();
  for (const { line, entry } of eachEntry(blockBytes)) {
    total += 1;
    // An unreadable line is reported and skipped; the next record must still chain to the last readable one.
    if (entry.__invalid) { invalid += 1; allService = false; problems.push(`line ${line}: ${entry.__reason ?? 'not valid JSON'}`); continue; }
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
      if (expectDid && entry.did !== expectDid) problems.push(`line ${line}: signed by ${entry.did ?? 'an unnamed signer'}, expected ${expectDid}`);      if (entry.did && didNamesClassicalKey(entry.did, entry.signer) === false) problems.push(`line ${line}: the Ed25519 signing key is not the one its DID names`);
    } else if (expectDid) {
      problems.push(`line ${line}: unsigned, expected a record signed by ${expectDid}`);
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
    entries: total,
    decisions: total - outcomes - invalid,
    outcomes,
    signed,
    unsigned: total - signed,
    pqSigned,
    postQuantum: total > 0 && pqSigned === total ? 'all' : pqSigned > 0 ? 'partial' : 'none',
    signerDids: [...signerDids],
    // 'service' only when every entry was written and signed by the ATP service from its own account.
    keyCustody: total > 0 && allService ? 'service' : 'same-user',
    problems,
  };
}
