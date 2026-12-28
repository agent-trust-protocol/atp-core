// Crumbs: this account's signed audit records, packed so that something outside this machine
// (ATP Studio, an auditor) can check them. Format and rules: ../SPEC-CRUMB-TRAIL.md
//
// A crumb is an audit record exactly as it was signed. Nothing is renamed, summarised or signed
// again, so the ID a person sees here (the record's hash) is the ID they see everywhere else.
//
// Nothing here runs from a guard hook. Sending happens only when a person runs the command.
import { readFileSync } from 'node:fs';
import { entryHash, readEntries, readHead, receiptProblems } from './audit.mjs';
import { didNamesKeys, verifyIdentitySignature, verifyPqSignature } from './identity.mjs';

export const CRUMB_TRAIL_TYPE = 'atp.crumb-trail.v1';
/** Most records in one trail file. */
export const MAX_CRUMBS = 100;
/**
 * Most bytes of records in one trail file, as JSON. A count alone is not a size: a record may hold
 * 8,192 characters of text that take six bytes each once escaped, so 100 records can pass 5 MB. A
 * trail always holds at least one record; the largest single record ATP writes is far below this.
 * A receiver should accept a body of at least 2,500,000 bytes, which leaves room for the receipt.
 */
export const MAX_TRAIL_BYTES = 2_000_000;
const GENESIS = 'genesis';
const HASH = /^[0-9a-f]{64}$/;
const SIG_ALGS = new Set(['Ed25519+ML-DSA-65', 'Ed25519+ML-DSA-65+ML-DSA-87']);
const wholePosition = (n) => Number.isSafeInteger(n) && n >= 1;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Pack the records from position `from`. Throws, rather than packing less than it was asked for,
 * when the trail or its end receipt would not survive the receiver's checks.
 */
export async function packCrumbs({ from = 1, limit = MAX_CRUMBS } = {}) {
  if (!wholePosition(from)) throw new Error('--from must be a whole number of at least 1');
  if (!wholePosition(limit) || limit > MAX_CRUMBS) throw new Error(`--limit must be a whole number from 1 to ${MAX_CRUMBS}`);
  // The receipt is read first: records appended while we read are simply left for next time.
  const receipt = readHead();
  if (receipt === null) throw new Error('there is no signed end receipt yet; one is written with the next guard decision');
  if (receipt.__invalid) throw new Error('the end receipt cannot be read; run: atp audit verify');
  const all = readEntries();
  const damaged = all.some((e) => e.__invalid);
  if (damaged) throw new Error('the trail has records that cannot be read; run: atp audit verify');
  const start = all.findIndex((e) => e.seq === from);
  if (from > receipt.count) return null; // nothing new
  if (start === -1) throw new Error(`there is no record ${from} (records written before atp-cli 0.7.0 have no position and cannot be packed)`);
  const records = [];
  let bytes = 0;
  for (const record of all.slice(start, start + limit)) {
    if (record.seq > receipt.count) break;
    bytes += Buffer.byteLength(JSON.stringify(record)) + 1;
    if (records.length && bytes > MAX_TRAIL_BYTES) break; // left for the next trail
    records.push(record);
  }
  const trail = { type: CRUMB_TRAIL_TYPE, did: receipt.did, from, to: records.at(-1).seq, records, receipt };
  const result = await verifyCrumbs(trail);
  if (!result.ok) throw new Error(`these records do not pass their own check, so they were not packed:\n  ${result.problems.join('\n  ')}\nrun: atp audit verify`);
  // Only the end of the whole trail can show that this trail was cut before we read it.
  const last = all.findLast((e) => wholePosition(e.seq));
  if (last.seq < receipt.count) throw new Error(`the end receipt says there are ${receipt.count} records but the trail ends at ${last.seq}; run: atp audit verify`);
  return trail;
}

/**
 * Check a crumb trail on its own, with no access to the trail it came from.
 * `complete` is true when it runs to the record the receipt names; otherwise `missing` says how
 * many newer records its writer had signed for but did not include.
 */
export async function verifyCrumbs(trail, { expectDid = null } = {}) {
  const problems = [];
  const done = (extra = {}) => ({ ok: problems.length === 0, did: null, from: null, to: null, count: 0, complete: false, missing: null, ...extra, problems });
  if (!isObject(trail) || trail.type !== CRUMB_TRAIL_TYPE) { problems.push(`not an ${CRUMB_TRAIL_TYPE} file`); return done(); }
  const { did, from, to, records, receipt } = trail;
  if (typeof did !== 'string' || !wholePosition(from) || !wholePosition(to) || !Array.isArray(records) || !records.length || records.length > MAX_CRUMBS || !isObject(receipt)) {
    problems.push('malformed crumb trail');
    return done();
  }
  if (expectDid && did !== expectDid) problems.push(`it is from ${did}, expected ${expectDid}`);
  if (records.length !== to - from + 1) problems.push(`it says it holds records ${from} to ${to} but has ${records.length}`);
  let prev = null;
  let keys = null;
  for (const [i, record] of records.entries()) {
    const at = `record ${from + i}`;
    const text = isObject(record) && ['hash', 'prev', 'did', 'signer', 'sig', 'pqSigner', 'pqSig', 'sigAlg', 'ts'].every((k) => typeof record[k] === 'string');
    if (!text || !HASH.test(record.hash)) { problems.push(`${at}: malformed, or not signed with both keys`); return done({ did, from, to }); }
    if (record.seq !== from + i) problems.push(`${at}: carries position ${record.seq}`);
    if (prev !== null ? record.prev !== prev : from === 1 && record.prev !== GENESIS) problems.push(`${at}: does not follow the record before it`);
    if (entryHash(record) !== record.hash) problems.push(`${at}: content does not match its hash`);
    if (!SIG_ALGS.has(record.sigAlg)) problems.push(`${at}: unsupported signature set ${record.sigAlg}`);
    if (record.did !== did) problems.push(`${at}: signed by ${record.did}, not by the identity this trail names`);
    if (!didNamesKeys(record.did, record.signer, record.pqSigner)) problems.push(`${at}: the signing keys are not the ones its DID names`);
    if (!(await verifyIdentitySignature(record.hash, record.signer, record.sig).catch(() => false))) problems.push(`${at}: invalid Ed25519 signature`);
    if (!verifyPqSignature(record.hash, record.pqSigner, record.pqSig)) problems.push(`${at}: invalid ML-DSA-65 signature`);
    prev = record.hash;
    keys = record;
  }
  const own = await receiptProblems(receipt);
  if (own.problems.length) problems.push(...own.problems.map((p) => `the end receipt cannot be relied on: ${p}`));
  else if (receipt.did !== did || receipt.signer !== keys.signer || receipt.pqSigner !== keys.pqSigner) problems.push('the end receipt was not signed by the identity that signed these records');
  else if (receipt.count < to) problems.push(`the end receipt stops at record ${receipt.count}, before record ${to}`);
  else if (receipt.count === to && receipt.head !== prev) problems.push(`the end receipt does not match record ${to}`);
  const missing = wholePosition(receipt.count) && receipt.count >= to ? receipt.count - to : null;
  return done({ did, from, to, count: records.length, complete: missing === 0, missing });
}

export function readCrumbFile(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { throw new Error(`cannot read ${file}`); }
  try { return JSON.parse(text); } catch { throw new Error(`${file} is not JSON`); }
}

/** HTTPS, or plain HTTP to this machine only: the token must not cross a network in the clear. */
export function receiverUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('--to needs the address of your ATP Studio, for example https://studio.example.com'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('--to must be an https:// address');
  if (url.username || url.password || url.search || url.hash) throw new Error('--to must be a plain address, with no sign-in details, query or fragment');
  return new URL('/v1/runtime/crumbs', url);
}

async function call(url, token, init, fetchImpl) {
  let response;
  try {
    // Never follow a redirect: it could carry the token and the records to another host.
    response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000), headers: { ...init.headers, authorization: `Bearer ${token}` } });
  } catch (error) {
    throw new Error(`could not reach ${url.origin} (${error.cause?.code ?? error.name})`);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${url.origin} refused: ${typeof body.detail === 'string' ? body.detail.slice(0, 300) : `HTTP ${response.status}`}`);
  return body;
}

/**
 * Send every record the receiver does not have yet; it says where to start. When there is nothing
 * new it is still shown our newest record, so a trail that was replaced here is noticed there.
 */
export async function sendCrumbs({ to, token, fetchImpl = fetch }) {
  const url = receiverUrl(to);
  if (!token) throw new Error('set ATP_STUDIO_TOKEN to the token Studio showed when you connected this machine');
  const state = await call(url, token, { method: 'GET' }, fetchImpl);
  const receipt = readHead();
  if (receipt?.did && state.did !== receipt.did) throw new Error(`this token is for ${state.did}, but this machine signs as ${receipt.did}`);
  if (!wholePosition(state.nextSeq)) throw new Error(`${url.origin} did not say which record it needs next`);
  let next = state.nextSeq;
  let sent = 0;
  for (;;) {
    let trail = await packCrumbs({ from: next });
    const fresh = trail !== null;
    if (!fresh) {
      if (sent) return { origin: url.origin, sent, last: next - 1 };
      // Nothing new, or this trail was wiped and started again. Only the receiver can tell which,
      // so it is always shown the newest record here to compare with what it holds.
      trail = await packCrumbs({ from: readHead().count, limit: 1 });
    }
    const result = await call(url, token, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(trail) }, fetchImpl);
    if (!fresh) return { origin: url.origin, sent: 0, last: next - 1 };
    // Progress is ours to check: a receiver that never moves on must not keep us here.
    if (result.nextSeq !== trail.to + 1) throw new Error(`${url.origin} did not confirm record ${trail.to}`);
    sent += trail.records.length;
    next = result.nextSeq;
  }
}
