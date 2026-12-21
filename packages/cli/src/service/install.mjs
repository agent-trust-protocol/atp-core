// Install and remove the ATP service on Linux (systemd).
//
// The installer runs as an administrator and sets up everything a guarded
// account must not be able to change:
//   - an administrator-owned copy of this CLI, which the hook and the service run;
//   - a service account with its own home for the policy, signing key and audit trail;
//   - one socket directory per enrolled account, closed to every other account;
//   - the declaration that switches hooks to service mode;
//   - the systemd unit;
//   - Claude Code managed-settings hooks, which user and project settings cannot remove.
//
// planInstall() is pure and returns the full list of changes; applyInstall()
// carries it out. `sudo atp service install --dry-run` prints the plan.
import { spawnSync } from 'node:child_process';
import { chmodSync, chownSync, closeSync, constants, cpSync, existsSync, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_PROFILES } from 'atp-profiles';
import { installClaude, managedSettingsFile, serviceHookCommand, uninstallClaude } from '../guard-claude.mjs';
import { DECLARATION_VERSION, SERVICE_ACCOUNT, parseAuditKey, readServiceDeclaration, serviceLayout, socketFor } from './layout.mjs';

export class InstallError extends Error {}

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const COPIED = ['bin', 'src', 'node_modules', 'package.json', 'LICENSE', 'README.md'];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  return { ok: result.status === 0, status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', missing: result.error?.code === 'ENOENT' };
}

/** Look up an account by name: { name, uid, gid, home } or null. */
export function lookupAccount(name) {
  const result = run('getent', ['passwd', name]);
  if (!result.ok) return null;
  const [login, , uid, gid, , home] = result.stdout.trim().split(':');
  return { name: login, uid: Number(uid), gid: Number(gid), home };
}

/** Other accounts that share this account's primary group (as primary group or as listed members). */
export function groupCompanions(account) {
  const others = new Set();
  const all = run('getent', ['passwd']);
  for (const line of all.stdout.split('\n')) {
    const [login, , , gid] = line.split(':');
    if (login && Number(gid) === account.gid && login !== account.name) others.add(login);
  }
  const group = run('getent', ['group', String(account.gid)]);
  const members = group.stdout.trim().split(':')[3] ?? '';
  for (const member of members.split(',')) if (member && member !== account.name) others.add(member);
  return [...others];
}

/**
 * A file the hook or the service will execute must not be changeable by
 * anyone but the administrator, and neither may any directory above it.
 * Returns the first path that fails, or null.
 */
export function untrustedAncestor(path, trustedUid = 0) {
  let current = realpathSync(path);
  for (;;) {
    const stat = lstatSync(current);
    if (stat.uid !== trustedUid || (stat.mode & 0o022) !== 0) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Paths the service account can change (its home, the socket directories under
 * a run directory it owns) are handled here without following links. The
 * installer runs as an administrator: a chown, chmod or write that followed a
 * link planted by the service account would hand that account any file on the
 * machine. Every change below is made through a file descriptor opened with
 * O_NOFOLLOW, after checking what was opened.
 */
export function ownDirectory(dir, uid, gid, mode) {
  try {
    mkdirSync(dir, { mode });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    throw new InstallError(`${dir} is not a plain directory (${error.code ?? error.message}); remove it and run the installer again`);
  }
  try {
    if (!fstatSync(fd).isDirectory()) throw new InstallError(`${dir} is not a directory`);
    fchownSync(fd, uid, gid);
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

/** Read a regular file in a directory the service account controls; undefined when absent. Never follows a link. */
export function readOwnedFile(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new InstallError(`${file} is not a plain file (${error.code ?? error.message}); remove it and run the installer again`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new InstallError(`${file} is not a plain file with a single link; remove it and run the installer again`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** Replace a file in a directory the service account controls: a new file, then a rename over the old name. */
export function writeOwnedFile(file, text, uid, gid, mode = 0o600) {
  const temporary = `${file}.atp-install-${process.pid}`;
  try { unlinkSync(temporary); } catch { /* absent */ }
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    writeSync(fd, text);
    fchownSync(fd, uid, gid);
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
  // rename replaces whatever is at `file` (a link included) and never writes through it.
  renameSync(temporary, file);
}

export function unitText({ node, layout }) {
  return `[Unit]
Description=ATP service (policy decisions, signing and audit for guarded agents)
After=systemd-tmpfiles-setup.service

[Service]
Type=simple
User=${SERVICE_ACCOUNT}
Group=${SERVICE_ACCOUNT}
Environment=ATP_HOME=${layout.home}
ExecStart=${node} ${layout.cliDir}/bin/atp.mjs service run
Restart=always
RestartSec=1
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
ReadWritePaths=${layout.home} ${layout.runDir}
UMask=0077

[Install]
WantedBy=multi-user.target
`;
}

export function tmpfilesText({ accounts, layout }) {
  const lines = [`d ${layout.runDir} 0755 ${SERVICE_ACCOUNT} ${SERVICE_ACCOUNT} -`];
  // Owned by the service, group = the account's own group, no access for anyone else.
  for (const account of accounts) lines.push(`d ${layout.runDir}/u${account.uid} 0750 ${SERVICE_ACCOUNT} ${account.gid} -`);
  return `# ATP service socket directories. Written by: atp service install\n${lines.join('\n')}\n`;
}

/** `auditKey` is only ever one an administrator already put in the declaration; the installer does not create it. */
export function declarationText({ accounts, layout, auditKey = null }) {
  const users = {};
  for (const account of accounts) users[account.uid] = { name: account.name, socket: socketFor(account.uid, layout.runDir) };
  return `${JSON.stringify({ version: DECLARATION_VERSION, users, ...(auditKey ? { auditKey } : {}) }, null, 2)}\n`;
}

/**
 * Check everything that must hold before anything is changed.
 * Returns { problems, accounts, node, layout, hookCommand }.
 */
export function planInstall({ users = [], profile, node = process.execPath, os = process.platform, uid = process.getuid?.(), sourceDir = PACKAGE_ROOT, existingProfile } = {}) {
  const problems = [];
  const layout = serviceLayout(os);
  if (!layout) return { problems: [`the ATP service installer supports Linux only for now (this is ${os})`], accounts: [], node, layout: null };
  if (uid !== 0) problems.push('run as an administrator: sudo atp service install ...');
  if (profile === undefined && existingProfile === undefined) problems.push(`choose the policy the service enforces: --profile <${Object.keys(BUILTIN_PROFILES).join('|')}>`);
  if (profile !== undefined && !Object.hasOwn(BUILTIN_PROFILES, profile)) problems.push(`unknown profile "${profile}" (built-in: ${Object.keys(BUILTIN_PROFILES).join(', ')})`);
  if (users.length === 0) problems.push('name at least one account to guard: --user <name>');
  const accounts = [];
  for (const name of [...new Set(users)]) {
    const account = lookupAccount(name);
    if (!account) { problems.push(`no such account: ${name}`); continue; }
    if (account.uid === 0) { problems.push('the administrator account cannot be guarded: it can change anything the service relies on'); continue; }
    if (account.name === SERVICE_ACCOUNT) { problems.push(`${SERVICE_ACCOUNT} is the service's own account`); continue; }
    const companions = groupCompanions(account);
    if (companions.length) { problems.push(`${name}'s primary group is shared with ${companions.join(', ')}; the socket directory would be open to them. Give ${name} a private primary group first.`); continue; }
    accounts.push(account);
  }
  let realNode = node;
  try {
    realNode = realpathSync(node);
    const weak = untrustedAncestor(realNode);
    if (weak) problems.push(`Node at ${realNode} can be changed by a non-administrator (${weak}). Install Node system-wide and run the installer with it.`);
  } catch (error) {
    problems.push(`cannot inspect Node at ${node}: ${error.message}`);
  }
  for (const item of ['bin', 'src', 'node_modules', 'package.json']) {
    if (!existsSync(join(sourceDir, item))) problems.push(`this CLI's ${item} was not found next to it (${sourceDir}); install the package globally (npm install -g @atpdeveloper/atp-cli) and run that copy`);
  }
  return { problems, accounts, node: realNode, layout, sourceDir, profile, hookCommand: serviceHookCommand(realNode, `${layout.cliDir}/bin/atp.mjs`) };
}

const systemdRunning = () => existsSync('/run/systemd/system');

/**
 * Carry out a plan with no problems. Returns a list of what was done.
 * Idempotent: running it again with more users adds them.
 */
export function applyInstall(plan, { start = true, log = () => {} } = {}) {
  if (plan.problems.length) throw new InstallError(plan.problems.join('\n'));
  const { layout, accounts, node } = plan;
  const done = [];
  const step = (text) => { done.push(text); log(text); };
  const must = (result, what) => { if (!result.ok) throw new InstallError(`${what} failed: ${(result.stderr || result.stdout).trim() || `exit ${result.status}`}`); };

  // 0. Before anything is changed: an administrator's audit key pin in an existing declaration is
  // carried over as it is. The installer never creates one, and refuses to drop a damaged one silently.
  let previous = null;
  let auditKey = null;
  if (existsSync(layout.declaration)) {
    try { previous = JSON.parse(readFileSync(layout.declaration, 'utf8')); } catch { /* unreadable: replaced in step 4 */ }
    try {
      auditKey = parseAuditKey(previous?.auditKey ?? undefined, layout.declaration);
    } catch (error) {
      throw new InstallError(`${error.message}. Correct or remove auditKey in that file, then run the installer again.`);
    }
  }

  // 1. Service account.
  let service = lookupAccount(SERVICE_ACCOUNT);
  if (!service) {
    must(run('useradd', ['--system', '--user-group', '--no-create-home', '--home-dir', layout.home, '--shell', '/usr/sbin/nologin', SERVICE_ACCOUNT]), 'creating the service account');
    service = lookupAccount(SERVICE_ACCOUNT);
    step(`created system account ${SERVICE_ACCOUNT}`);
  }

  // 2. Administrator-owned copy of the CLI.
  rmSync(layout.cliDir, { recursive: true, force: true });
  mkdirSync(layout.cliDir, { recursive: true, mode: 0o755 });
  for (const item of COPIED) {
    const from = join(plan.sourceDir, item);
    if (existsSync(from)) cpSync(from, join(layout.cliDir, item), { recursive: true, dereference: true });
  }
  must(run('chown', ['-R', '0:0', dirname(layout.cliDir)]), 'setting ownership of the CLI copy');
  must(run('chmod', ['-R', 'u=rwX,go=rX', dirname(layout.cliDir)]), 'setting permissions of the CLI copy');
  const bin = `${layout.cliDir}/bin/atp.mjs`;
  must(run(node, [bin, 'version'], { env: { PATH: '/usr/bin:/bin', NO_COLOR: '1' } }), 'running the installed CLI copy');
  const weak = untrustedAncestor(bin);
  if (weak) throw new InstallError(`${weak} can be changed by a non-administrator; the installed CLI would not be trustworthy`);
  step(`installed the CLI to ${layout.cliDir} (administrator-owned)`);

  // 3. Service home: policy, signing key, audit trail.
  // The home's parent belongs to the administrator; the home itself and everything in it belong to
  // the service account, so nothing in it is followed (see ownDirectory and writeOwnedFile).
  mkdirSync(dirname(layout.home), { recursive: true });
  ownDirectory(layout.home, service.uid, service.gid, 0o700);
  const settingsFile = join(layout.home, 'settings.json');
  const currentText = readOwnedFile(settingsFile);
  let current = {};
  if (currentText !== undefined) {
    try { current = JSON.parse(currentText); } catch (error) { throw new InstallError(`${settingsFile}: ${error.message}`); }
    if (!current || typeof current !== 'object' || Array.isArray(current)) throw new InstallError(`${settingsFile}: must be a JSON object`);
  }
  if (plan.profile !== undefined || currentText === undefined) {
    writeOwnedFile(settingsFile, `${JSON.stringify({ ...current, profile: plan.profile ?? current.profile }, null, 2)}\n`, service.uid, service.gid, 0o600);
    step(`service policy: ${plan.profile ?? current.profile} (${settingsFile})`);
  }
  if (!existsSync(join(layout.home, 'identity.json'))) {
    must(run('runuser', ['-u', SERVICE_ACCOUNT, '--', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', `ATP_HOME=${layout.home}`, 'NO_COLOR=1', node, bin, 'identity', 'create']), 'creating the service signing key');
    step('created the service signing key');
  }

  // 4. Declaration: which accounts are enrolled, and their sockets.
  mkdirSync(layout.configDir, { recursive: true, mode: 0o755 });
  chownSync(layout.configDir, 0, 0);
  chmodSync(layout.configDir, 0o755);
  const merged = new Map();
  if (existsSync(layout.declaration)) {
    try {
      for (const [id, entry] of Object.entries(previous?.users ?? {})) {
        const account = typeof entry?.name === 'string' ? lookupAccount(entry.name) : null;
        if (account && String(account.uid) === id) merged.set(account.uid, account);
      }
    } catch { /* replaced below */ }
  }
  for (const account of accounts) merged.set(account.uid, account);
  const enrolled = [...merged.values()].sort((a, b) => a.uid - b.uid);
  writeFileSync(layout.declaration, declarationText({ accounts: enrolled, layout, auditKey }), { mode: 0o644 });
  chownSync(layout.declaration, 0, 0);
  chmodSync(layout.declaration, 0o644);
  step(`enrolled: ${enrolled.map((a) => a.name).join(', ')} (${layout.declaration})`);

  // 5. Socket directories, recreated at boot by systemd-tmpfiles.
  mkdirSync(dirname(layout.tmpfiles), { recursive: true });
  writeFileSync(layout.tmpfiles, tmpfilesText({ accounts: enrolled, layout }), { mode: 0o644 });
  mkdirSync(layout.runDir, { recursive: true });
  chownSync(layout.runDir, service.uid, service.gid);
  chmodSync(layout.runDir, 0o755);
  // The run directory belongs to the service account, so each socket directory is set up without following links.
  for (const account of enrolled) ownDirectory(dirname(socketFor(account.uid, layout.runDir)), service.uid, account.gid, 0o750);
  step(`socket directories under ${layout.runDir}, one per account`);

  // 6. systemd unit.
  mkdirSync(dirname(layout.unit), { recursive: true });
  writeFileSync(layout.unit, unitText({ node, layout }), { mode: 0o644 });
  let started = false;
  if (start && systemdRunning()) {
    must(run('systemctl', ['daemon-reload']), 'systemctl daemon-reload');
    must(run('systemctl', ['enable', 'atpd.service']), 'systemctl enable');
    must(run('systemctl', ['restart', 'atpd.service']), 'systemctl restart');
    started = true;
    step('enabled and started atpd.service');
  } else {
    step(`wrote ${layout.unit}; systemd is not running here, so the service was not started`);
  }

  // 7. Claude Code managed settings: hooks no user or project setting can remove.
  const claude = installClaude('managed', '/', plan.hookCommand);
  chownSync(claude.file, 0, 0);
  chmodSync(claude.file, 0o644);
  step(`Claude Code managed hooks: ${claude.file}`);

  return { done, started, enrolled, hookCommand: plan.hookCommand, managedSettings: claude.file, layout };
}

/**
 * Remove the service. The audit trail, policy and signing key in the service
 * home are evidence and are kept; so is the service account that owns them.
 */
export function applyUninstall({ os = process.platform, uid = process.getuid?.(), log = () => {} } = {}) {
  const layout = serviceLayout(os);
  if (!layout) throw new InstallError('the ATP service installer supports Linux only for now');
  if (uid !== 0) throw new InstallError('run as an administrator: sudo atp service uninstall');
  const done = [];
  const step = (text) => { done.push(text); log(text); };
  // Hooks first: while they are installed and the service is gone, every tool call blocks.
  const claude = uninstallClaude('managed', '/');
  if (claude.removed) step(`removed ATP hooks from ${claude.file}`);
  if (existsSync(layout.unit)) {
    if (systemdRunning()) { run('systemctl', ['disable', '--now', 'atpd.service']); }
    rmSync(layout.unit, { force: true });
    if (systemdRunning()) run('systemctl', ['daemon-reload']);
    step('stopped and removed atpd.service');
  }
  for (const [path, what] of [[layout.declaration, 'declaration'], [layout.tmpfiles, 'socket directory rules']]) {
    if (existsSync(path)) { rmSync(path, { force: true }); step(`removed ${what} (${path})`); }
  }
  for (const dir of [layout.runDir, dirname(layout.cliDir)]) {
    if (existsSync(dir)) { rmSync(dir, { recursive: true, force: true }); step(`removed ${dir}`); }
  }
  try { rmdirSync(layout.configDir); } catch { /* not empty or absent: leave it */ }
  const kept = existsSync(layout.home) ? layout.home : null;
  if (kept) step(`kept ${kept} (policy, signing key and audit trail) and the ${SERVICE_ACCOUNT} account`);
  return { done, kept, managedSettings: managedSettingsFile() };
}

/** Read-only summary for `atp service status`. */
export function serviceStatus({ os = process.platform } = {}) {
  const layout = serviceLayout(os);
  if (!layout) return { supported: false };
  let enrolled = [];
  try { enrolled = Object.entries(JSON.parse(readFileSync(layout.declaration, 'utf8')).users ?? {}).map(([id, e]) => ({ uid: Number(id), name: e.name ?? null, socket: e.socket, listening: existsSync(e.socket) })); } catch { /* not declared */ }
  // The pin is shown only from a declaration that passes the same checks the hook applies.
  let auditKey = null;
  let declarationProblem = null;
  try { auditKey = readServiceDeclaration({ file: layout.declaration })?.auditKey ?? null; } catch (error) { declarationProblem = error.message; }
  return {
    supported: true,
    auditKey,
    declarationProblem,
    declared: existsSync(layout.declaration),
    declaration: layout.declaration,
    unit: existsSync(layout.unit) ? layout.unit : null,
    cli: existsSync(`${layout.cliDir}/bin/atp.mjs`) ? layout.cliDir : null,
    home: layout.home,
    enrolled,
  };
}
