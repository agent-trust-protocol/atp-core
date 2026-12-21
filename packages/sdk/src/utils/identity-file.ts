/**
 * A did:atp identity saved in a file, so an agent keeps the same identifier
 * from one run to the next (Node only; imported from `atp-sdk/node`).
 *
 * The file uses the same format as the ATP CLI's `~/.atp/identity.json`
 * (version 1: the DID plus base64url Ed25519 and ML-DSA-65 key pairs), so
 * `ATP_HOME=<dir> atp identity show` prints the same DID. Pass the file to the
 * guard with `atp guard hook agent --identity <file>` rather than pointing
 * ATP_HOME at a project folder: ATP_HOME also selects the CLI's trusted
 * settings, and a project's `.atp/settings.json` must only ever tighten them.
 *
 * The file holds secret keys. On POSIX systems it is written owner-only (0600),
 * a directory this call creates is 0700, and a file that another account owns
 * or can read is refused rather than used. On Windows the file gets the
 * folder's default permissions and none of this is checked.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CryptoUtils } from './crypto.js';
import { DidAtp } from './did.js';

export const IDENTITY_FILE_VERSION = 1;

export interface LocalIdentity {
  /** The did:atp identifier named by the two public keys. */
  did: string;
  /**
   * The secret keys in the form `Agent.create(name, { did, privateKey })`
   * takes: hex of the Ed25519 secret key followed by the ML-DSA-65 secret key.
   */
  privateKey: string;
  /** The file the identity was read from or written to. */
  file: string;
  /** True when this call generated the identity and wrote the file. */
  created: boolean;
}

export interface LoadOrCreateIdentityOptions {
  /** Domain for a new identity. Default `localhost` (local only, not resolvable). */
  domain?: string;
  /** Path segments for a new identity. Default `['agent']`. */
  path?: string[];
}

export class IdentityFileError extends Error {
  constructor(message: string, public file: string) {
    super(message);
    this.name = 'IdentityFileError';
  }
}

interface StoredKeyPair { publicKey: string; secretKey: string }
interface StoredIdentity {
  version: number;
  did: string;
  created: string;
  ed25519: StoredKeyPair;
  mlDsa65: StoredKeyPair;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const unb64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64url'));
const PROBE = 'atp-sdk identity file check';

function isKeyPair(value: unknown): value is StoredKeyPair {
  return !!value && typeof (value as StoredKeyPair).publicKey === 'string' && typeof (value as StoredKeyPair).secretKey === 'string';
}

function toLocalIdentity(stored: StoredIdentity, file: string, created: boolean): LocalIdentity {
  const privateKey = Buffer.concat([Buffer.from(stored.ed25519.secretKey, 'base64url'), Buffer.from(stored.mlDsa65.secretKey, 'base64url')]).toString('hex');
  return { did: stored.did, privateKey, file, created };
}

async function readIdentity(file: string): Promise<LocalIdentity> {
  if (process.platform !== 'win32') {
    const info = statSync(file);
    const mode = info.mode & 0o777;
    // Someone else's key file would give this agent an identity whose keys
    // they know, so a file you did not create is never "fixed" into use.
    const notYours = 'If you did not create this file (for example, it came with a project you cloned), delete it and a new identity will be created.';
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
      throw new IdentityFileError(`${file} holds secret keys but belongs to another account (uid ${info.uid}). ${notYours}`, file);
    }
    if ((mode & 0o077) !== 0) {
      throw new IdentityFileError(`${file} holds secret keys but other accounts can read it (mode 0${mode.toString(8)}). If you created it, run: chmod 600 ${file}. ${notYours}`, file);
    }
  }
  let stored: StoredIdentity;
  try {
    stored = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new IdentityFileError(`${file} is not valid JSON (${error instanceof Error ? error.message : String(error)})`, file);
  }
  if (!stored || stored.version !== IDENTITY_FILE_VERSION || typeof stored.did !== 'string' || !isKeyPair(stored.ed25519) || !isKeyPair(stored.mlDsa65)) {
    throw new IdentityFileError(`${file} is not an ATP identity file (version ${IDENTITY_FILE_VERSION} with ed25519 and mlDsa65 key pairs)`, file);
  }
  const parsed = DidAtp.parse(stored.did);
  const edPublic = unb64(stored.ed25519.publicKey);
  const pqPublic = unb64(stored.mlDsa65.publicKey);
  if (!parsed || parsed.e1 !== CryptoUtils.e1Fingerprint(edPublic) || parsed.pq1 !== CryptoUtils.pq1Fingerprint(pqPublic)) {
    throw new IdentityFileError(`${file}: the DID does not name the public keys stored with it`, file);
  }
  // The secret keys must belong to the public keys the DID names.
  let edOk = false;
  try {
    edOk = await CryptoUtils.verifyEd25519(PROBE, await CryptoUtils.signEd25519(PROBE, unb64(stored.ed25519.secretKey)), edPublic);
  } catch {
    edOk = false;
  }
  let pqOk = false;
  try {
    pqOk = CryptoUtils.verifyMlDsa65(PROBE, CryptoUtils.signMlDsa65(PROBE, unb64(stored.mlDsa65.secretKey)), pqPublic);
  } catch {
    pqOk = false;
  }
  if (!edOk || !pqOk) throw new IdentityFileError(`${file}: a secret key does not match its public key`, file);
  return toLocalIdentity(stored, file, false);
}

/**
 * Read the identity saved in `file`, or, when there is no such file, generate
 * a new hybrid Ed25519 + ML-DSA-65 identity and save it there.
 *
 * @example
 * ```typescript
 * import { Agent } from 'atp-sdk';
 * import { loadOrCreateIdentity } from 'atp-sdk/node';
 *
 * const identity = await loadOrCreateIdentity('.atp/identity.json', { path: ['my-agent'] });
 * const agent = await Agent.create('my-agent', identity);
 * // agent.getDID() is the same on every run
 * ```
 */
export async function loadOrCreateIdentity(file: string, options: LoadOrCreateIdentityOptions = {}): Promise<LocalIdentity> {
  if (existsSync(file)) return readIdentity(file);
  const { did, keyPair } = await DidAtp.generate(options.domain ?? 'localhost', options.path ?? ['agent']);
  const stored: StoredIdentity = {
    version: IDENTITY_FILE_VERSION,
    did,
    created: new Date().toISOString(),
    ed25519: { publicKey: b64(keyPair.ed25519.publicKey), secretKey: b64(keyPair.ed25519.secretKey) },
    mlDsa65: { publicKey: b64(keyPair.mlDsa65.publicKey), secretKey: b64(keyPair.mlDsa65.secretKey) },
  };
  const dir = dirname(file);
  const dirExisted = existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!dirExisted && process.platform !== 'win32') chmodSync(dir, 0o700);
  // Write a private temporary file, then link it into place, so a reader
  // never sees half a key file. The link fails if another process saved an
  // identity first; keep theirs, because replacing it would discard keys that
  // may already be in use.
  // A random name, so a file left by a run that stopped here (PID 1 again in a
  // container) cannot block the next one.
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    linkSync(tmp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readIdentity(file);
    throw error;
  } finally {
    unlinkSync(tmp);
  }
  return toLocalIdentity(stored, file, true);
}
