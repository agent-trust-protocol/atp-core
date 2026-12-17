// Where the ATP service (atpd) is declared on this machine.
//
// The declaration is a small JSON file in a system location that only an
// administrator can write. Its presence switches the hooks from local mode
// (this user's own policy, key and audit trail) to service mode. The location
// is fixed per platform and is never taken from the environment or from the
// project: a repository or a process running as the user must not be able to
// point the hook at a service of its own, or make an installed one disappear.
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { platform } from 'node:os';

export class ServiceConfigError extends Error {}

/** The fixed declaration file for this platform, or null where service mode is not supported yet. */
export function serviceConfigFile(os = platform()) {
  if (os === 'linux') return '/etc/atp/service.json';
  if (os === 'darwin') return '/Library/Application Support/ATP/service.json';
  return null;
}

/**
 * Read the service declaration.
 *   - returns null when no service is declared (local mode);
 *   - returns { socket, file } when a valid declaration exists;
 *   - throws ServiceConfigError when a declaration exists but cannot be
 *     trusted or understood. Callers must block on that, never fall back to
 *     local mode: a broken declaration means an administrator intended
 *     service mode.
 * `file` and `trustedUid` are parameters for tests only; nothing on the hook
 * path passes them.
 */
export function readServiceConfig({ file = serviceConfigFile(), trustedUid = 0 } = {}) {
  if (file === null) return null;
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
  if (typeof value.socket !== 'string' || !isAbsolute(value.socket)) throw new ServiceConfigError(`${file}: socket must be an absolute path`);
  return { socket: value.socket, file };
}
