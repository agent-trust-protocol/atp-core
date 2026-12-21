// Shield-1 step 3: the parts of the installer that can be checked without
// administrator rights. The install itself is exercised in a root sandbox
// (see the Shield-1 evidence record), not here.
import assert from 'node:assert/strict';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { hookCommand, isServiceHookCommand, serviceHookCommand } from '../src/guard-claude.mjs';
import { declarationText, ownDirectory, planInstall, readOwnedFile, tmpfilesText, unitText, untrustedAncestor, writeOwnedFile } from '../src/service/install.mjs';
import { readServiceConfig, readServiceDeclaration, serviceLayout, socketFor } from '../src/service/layout.mjs';

const posix = process.platform !== 'win32';
const layout = serviceLayout('linux');
const accounts = [{ name: 'ana', uid: 1001, gid: 1001, home: '/home/ana' }, { name: 'bo', uid: 1002, gid: 1002, home: '/home/bo' }];

test('E2C-SHIELD-120: the managed hook command carries no per-user paths and starts from an empty environment', () => {
  const command = serviceHookCommand('/usr/bin/node', '/opt/atp/cli/bin/atp.mjs');
  assert.equal(command, '/usr/bin/env -i PATH=/usr/bin:/bin "/usr/bin/node" "/opt/atp/cli/bin/atp.mjs" guard hook claude-code');
  assert.ok(isServiceHookCommand(command));
  assert.ok(!command.includes('--atp-home'));
  assert.ok(!isServiceHookCommand(`${command} --atp-home /tmp/x`));
  assert.ok(!isServiceHookCommand(`FOO=1 ${command}`));
  if (posix) assert.ok(!isServiceHookCommand(hookCommand()), 'the per-user command is a different shape');
});

test('E2C-SHIELD-121: each enrolled account gets its own socket directory, closed to other accounts', () => {
  const rules = tmpfilesText({ accounts, layout }).split('\n');
  assert.ok(rules.includes('d /run/atp 0755 atpd atpd -'));
  assert.ok(rules.includes('d /run/atp/u1001 0750 atpd 1001 -'));
  assert.ok(rules.includes('d /run/atp/u1002 0750 atpd 1002 -'));
  const declared = JSON.parse(declarationText({ accounts, layout }));
  assert.deepEqual(declared, { version: 1, users: { 1001: { name: 'ana', socket: '/run/atp/u1001/atpd.sock' }, 1002: { name: 'bo', socket: '/run/atp/u1002/atpd.sock' } } });
  assert.equal(socketFor(1001), '/run/atp/u1001/atpd.sock');
});

test('E2C-SHIELD-122: a hook reads only its own account\'s socket from the declaration', { skip: !posix }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'atp-inst-')));
  try {
    const file = join(dir, 'service.json');
    writeFileSync(file, declarationText({ accounts, layout }), { mode: 0o644 });
    const trustedUid = process.getuid();
    assert.equal(readServiceConfig({ file, trustedUid, uid: 1001 }).socket, '/run/atp/u1001/atpd.sock');
    assert.equal(readServiceConfig({ file, trustedUid, uid: 1002 }).socket, '/run/atp/u1002/atpd.sock');
    assert.throws(() => readServiceConfig({ file, trustedUid, uid: 1003 }), /not enrolled/);
    assert.deepEqual(readServiceDeclaration({ file, trustedUid }).users.map((u) => u.uid), [1001, 1002]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('E2C-SHIELD-123: the unit runs the administrator-owned CLI as the service account with its own home', () => {
  const unit = unitText({ node: '/usr/bin/node', layout });
  for (const line of ['User=atpd', 'Environment=ATP_HOME=/var/lib/atp', 'ExecStart=/usr/bin/node /opt/atp/cli/bin/atp.mjs service run', 'NoNewPrivileges=yes', 'ProtectHome=yes', 'ProtectSystem=strict', 'ReadWritePaths=/var/lib/atp /run/atp', 'Restart=always']) {
    assert.ok(unit.split('\n').includes(line), line);
  }
});

test('E2C-SHIELD-124: the installer refuses before changing anything when a precondition fails', () => {
  const problems = (options) => planInstall({ node: process.execPath, ...options }).problems.join('\n');
  assert.match(problems({ os: 'darwin', uid: 0, users: ['x'], profile: 'safe-default' }), /Linux only/);
  if (process.platform !== 'linux') return;
  assert.match(problems({ uid: 1000, users: ['root'], profile: 'safe-default' }), /run as an administrator/);
  assert.match(problems({ uid: 0, users: [], profile: 'safe-default' }), /at least one account/);
  assert.match(problems({ uid: 0, users: ['root'], profile: 'safe-default' }), /administrator account cannot be guarded/);
  assert.match(problems({ uid: 0, users: ['no-such-account-xyz'], profile: 'safe-default' }), /no such account/);
  assert.match(problems({ uid: 0, users: ['root'], profile: 'made-up' }), /unknown profile/);
  assert.match(problems({ uid: 0, users: ['root'] }), /choose the policy/);
  assert.doesNotMatch(problems({ uid: 0, users: ['root'], existingProfile: 'dev-mode' }), /choose the policy/);
});

test('E2C-SHIELD-125: code a non-administrator can change is not accepted as the hook or service program', { skip: !posix }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'atp-inst-')));
  try {
    const me = process.getuid();
    mkdirSync(join(dir, 'safe', 'bin'), { recursive: true });
    const file = join(dir, 'safe', 'bin', 'node');
    writeFileSync(file, '');
    for (const path of [dir, join(dir, 'safe'), join(dir, 'safe', 'bin'), file]) chmodSync(path, 0o755);
    // Trusting this account as "the administrator": everything up to the temp root passes or the temp root itself fails.
    const first = untrustedAncestor(file, me);
    assert.ok(first === null || !first.startsWith(dir), 'nothing inside the prepared tree is flagged');
    chmodSync(join(dir, 'safe'), 0o775);                       // group-writable directory above the binary
    assert.equal(untrustedAncestor(file, me), join(dir, 'safe'));
    chmodSync(join(dir, 'safe'), 0o755);
    chmodSync(file, 0o757);                                    // world-writable binary
    assert.equal(untrustedAncestor(file, me), file);
    chmodSync(file, 0o755);
    assert.equal(untrustedAncestor(file, me + 1), file);       // owned by someone other than the administrator
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('E2C-SHIELD-126: service mode is not offered as a finished feature: install refuses without --experimental', () => {
  const bin = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [bin, 'service', 'install', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  const refused = run('--profile', 'safe-default', '--user', 'root');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /experimental and has not been independently reviewed/);
  assert.match(refused.stdout + refused.stderr, /--experimental/);
  // With the flag, the ordinary preconditions are what stop it (never an actual install in a test).
  const gated = run('--experimental', '--profile', 'no-such-profile', '--user', 'root');
  assert.notEqual(gated.status, 0);
  assert.doesNotMatch(gated.stdout + gated.stderr, /has not been independently reviewed\.\n/);
  assert.match(gated.stdout + gated.stderr, /Cannot install the ATP service|Linux only/);
  const help = spawnSync(process.execPath, [bin, 'help'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.match(help.stdout, /EXPERIMENTAL/);
});

test('E2C-SHIELD-192: the installer never follows a link the service account planted in its home or run directory', { skip: !posix }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'atp-inst-')));
  try {
    const me = { uid: process.getuid(), gid: process.getgid() };
    // A file and a directory the service account must not be able to reach through the installer.
    const victimFile = join(dir, 'victim-file');
    const victimDir = join(dir, 'victim-dir');
    writeFileSync(victimFile, 'root-only\n', { mode: 0o600 });
    mkdirSync(victimDir, { mode: 0o700 });
    const home = join(dir, 'home');
    const run = join(dir, 'run');
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(run, { mode: 0o755 });

    // settings.json replaced by a link: neither read nor written through.
    symlinkSync(victimFile, join(home, 'settings.json'));
    assert.throws(() => readOwnedFile(join(home, 'settings.json')), /not a plain file/);
    writeOwnedFile(join(home, 'settings.json'), '{"profile":"standard"}\n', me.uid, me.gid);
    assert.equal(readFileSync(victimFile, 'utf8'), 'root-only\n');
    assert.equal(statSync(victimFile).mode & 0o777, 0o600);
    assert.ok(lstatSync(join(home, 'settings.json')).isFile(), 'the link itself was replaced by a plain file');

    // A hard link to another file is refused too.
    const hard = join(home, 'hard.json');
    linkSync(victimFile, hard);
    assert.throws(() => readOwnedFile(hard), /single link/);

    // A socket directory replaced by a link to another directory: refused, the target is not touched.
    symlinkSync(victimDir, join(run, 'u4101'));
    assert.throws(() => ownDirectory(join(run, 'u4101'), me.uid, me.gid, 0o750), /not a plain directory/);
    assert.equal(statSync(victimDir).mode & 0o777, 0o700);

    // The ordinary cases still work.
    ownDirectory(join(run, 'u4102'), me.uid, me.gid, 0o750);
    assert.equal(statSync(join(run, 'u4102')).mode & 0o777, 0o750);
    assert.equal(readOwnedFile(join(home, 'absent.json')), undefined);
    assert.equal(readOwnedFile(join(home, 'settings.json')), '{"profile":"standard"}\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
