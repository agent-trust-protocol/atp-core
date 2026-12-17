// Where the ATP service (atpd) lives on this machine, and how a hook finds it.
//
// The declaration is a small JSON file in a system location that only an
// administrator can write. Its presence switches the hooks from local mode
// (this user's own policy, key and audit trail) to service mode. The location
// is fixed per platform and is never taken from the environment or from the
// project: a repository or a process running as the user must not be able to
// point the hook at a service of its own, or make an installed one disappear.
//
// Each enrolled account has its own socket, in a directory only that account
// (and the service) can enter. The service knows who is asking by which socket
// the request arrived on; the operating system's file permissions enforce it.
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { platform } from 'node:os';

export class ServiceConfigError extends Error {}

export const SERVICE_ACCOUNT = 'atpd';
export const DECLARATION_VERSION = 1;

/** Fixed install locations for this platform, or null where service mode is not supported yet. */
export function serviceLayout(os = platform()) {
  if (os !== 'linux') return null;
  return {
    declaration: '/etc/atp/service.json',
    configDir: '/etc/atp',
    home: '/var/lib/atp',
    runDir: '/run/atp',
    cliDir: '/opt/atp/cli',
    unit: '/etc/systemd/system/atpd.service',
    tmpfiles: '/etc/tmpfiles.d/atp.conf',
  };
}

/** The fixed declaration file for this platform, or null where service mode is not supported yet. */
export function serviceConfigFile(os = platform()) {
  return serviceLayout(os)?.declaration ?? null;
}

/** The socket an enrolled account uses. */
export function socketFor(uid, runDir = serviceLayout('linux').runDir) {
  return `${runDir}/u${uid}/atpd.sock`;
}

/**
 * The optional audit key pin: `auditKey: { alg: 'ML-DSA-87', fingerprint }`,
 * where the fingerprint is the SHA-256 of the service's ML-DSA-87 public key,
 * base64url, as `atp identity` prints it. An administrator adds it by hand;
 * the installer never invents it. Because the declaration is writable only by
 * an administrator, it is a place to keep the fingerprint that the signing
 * account cannot change. Returns null when absent; throws when present but
 * malformed, so a damaged pin is never read as "no pin".
 */
export function parseAuditKey(value, file = 'declaration') {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ServiceConfigError(`${file}: auditKey must be an object`);
  if (Object.keys(value).sort().join() !== 'alg,fingerprint') throw new ServiceConfigError(`${file}: auditKey must have exactly alg and fingerprint`);
  if (value.alg !== 'ML-DSA-87') throw new ServiceConfigError(`${file}: auditKey.alg must be ML-DSA-87`);
  if (typeof value.fingerprint !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.fingerprint)) throw new ServiceConfigError(`${file}: auditKey.fingerprint must be the SHA-256 of the public key in base64url (43 characters)`);
  return { alg: value.alg, fingerprint: value.fingerprint };
}

function readDeclaration(file, trustedUid) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw new ServiceConfigError(`${file}: ${error.code ?? error.message}`);
  }
  if (!stat.isFile()) throw new ServiceConfigError(`${file}: not a regular file`);
  if (stat.uid !== trustedUid) throw new ServiceConfigError(`${file}: not owned by the administrator account`);
  if ((stat.mode & 0o022) !== 0) throw new ServiceConfigError(`${file}: writable by group or others`);
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ServiceConfigError(`${file}: ${error.message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ServiceConfigError(`${file}: must be a JSON object`);
  if (value.version !== DECLARATION_VERSION) throw new ServiceConfigError(`${file}: unsupported version`);
  if (!value.users || typeof value.users !== 'object' || Array.isArray(value.users)) throw new ServiceConfigError(`${file}: users must be an object`);
  const users = [];
  for (const [key, entry] of Object.entries(value.users)) {
    if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new ServiceConfigError(`${file}: user keys must be numeric account ids`);
    if (!entry || typeof entry.socket !== 'string' || !isAbsolute(entry.socket)) throw new ServiceConfigError(`${file}: socket for ${key} must be an absolute path`);
    users.push({ uid: Number(key), name: typeof entry.name === 'string' ? entry.name : null, socket: entry.socket });
  }
  return { file, users, auditKey: parseAuditKey(value.auditKey, file) };
}

/**
 * Every enrolled account, for the service itself. Null when nothing is declared.
 * `file` and `trustedUid` are parameters for tests only.
 */
export function readServiceDeclaration({ file = serviceConfigFile(), trustedUid = 0 } = {}) {
  if (file === null) return null;
  return readDeclaration(file, trustedUid);
}

/**
 * What a hook needs: the socket for the account it is running as.
 *   - returns null when no service is declared (local mode);
 *   - returns { socket, file } when this account is enrolled (the hook has no
 *     use for the optional audit key pin; a malformed pin still makes the
 *     declaration invalid here, and readServiceDeclaration exposes a valid one);
 *   - throws ServiceConfigError when a declaration exists but cannot be
 *     trusted or understood, or does not enrol this account. Callers must
 *     block on that, never fall back to local mode: a declaration means an
 *     administrator intended service mode for this machine.
 * `file`, `trustedUid` and `uid` are parameters for tests only; nothing on
 * the hook path passes them.
 */
export function readServiceConfig({ file = serviceConfigFile(), trustedUid = 0, uid = process.getuid?.() } = {}) {
  if (file === null) return null;
  const declaration = readDeclaration(file, trustedUid);
  if (declaration === null) return null;
  const mine = declaration.users.find((user) => user.uid === uid);
  if (!mine) throw new ServiceConfigError('this account is not enrolled with the ATP service; ask an administrator to run: sudo atp service install --experimental --user <name>');
  return { socket: mine.socket, file };
}
