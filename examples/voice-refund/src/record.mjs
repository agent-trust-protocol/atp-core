// A signed list of decisions. Each entry holds the hash of the one before it, and is signed with both
// keys of the desk's did:atp identity. Hashing and signing come from atp-sdk.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CryptoUtils } from 'atp-sdk';
import { loadOrCreateIdentity } from 'atp-sdk/node';

const START = '0'.repeat(64);
const message = (hash) => `atp-voice-refund-record-v1:${hash}`;
const encode = (bytes) => Buffer.from(bytes).toString('base64url');
const decode = (text) => new Uint8Array(Buffer.from(String(text ?? ''), 'base64url'));

/** Check every entry against the expected keys. A list cut short at the end still passes: see the README. */
export async function verifyEntries(entries, publicKeys, did) {
  let prev = START;
  for (const [index, entry] of entries.entries()) {
    const fail = (reason) => ({ ok: false, reason: `entry ${index + 1}: ${reason}` });
    if (!entry || typeof entry !== 'object') return fail('not an entry');
    const { hash, signatures, ...body } = entry;
    if (body.seq !== index + 1 || body.prev !== prev) return fail('out of order, or one is missing');
    if (body.agent !== did) return fail('made by another agent');
    if (CryptoUtils.hash(JSON.stringify(body)) !== hash) return fail('contents were changed');
    const signed = await CryptoUtils.verifyEd25519(message(hash), decode(signatures?.ed25519), publicKeys.ed25519)
      && CryptoUtils.verifyMlDsa65(message(hash), decode(signatures?.mlDsa65), publicKeys.mlDsa65);
    if (!signed) return fail('signature does not match');
    prev = hash;
  }
  return { ok: true };
}

export async function openRecord(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The loader checks that the stored keys belong to the DID.
  const { did, file: identityFile } = await loadOrCreateIdentity(join(dir, 'identity.json'), { path: ['refund-desk'] });
  const stored = JSON.parse(readFileSync(identityFile, 'utf8'));
  const publicKeys = { ed25519: decode(stored.ed25519.publicKey), mlDsa65: decode(stored.mlDsa65.publicKey) };
  const secretKeys = { ed25519: decode(stored.ed25519.secretKey), mlDsa65: decode(stored.mlDsa65.secretKey) };

  const file = join(dir, 'record.jsonl');
  const entries = existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const opened = await verifyEntries(entries, publicKeys, did);
  if (!opened.ok) throw new Error(`The saved record does not verify (${opened.reason}). Keep a copy if you need it, then run: npm run reset`);

  return {
    did,
    publicKeys,
    entries: () => structuredClone(entries),
    verify: () => verifyEntries(entries, publicKeys, did),
    /** Callers must append one at a time; the desk does. */
    async append(fields) {
      const body = { seq: entries.length + 1, time: new Date().toISOString(), agent: did, ...fields, prev: entries.at(-1)?.hash ?? START };
      const hash = CryptoUtils.hash(JSON.stringify(body));
      const entry = {
        ...body,
        hash,
        signatures: {
          ed25519: encode(await CryptoUtils.signEd25519(message(hash), secretKeys.ed25519)),
          mlDsa65: encode(CryptoUtils.signMlDsa65(message(hash), secretKeys.mlDsa65)),
        },
      };
      appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600, flush: true });
      entries.push(entry);
    },
  };
}
