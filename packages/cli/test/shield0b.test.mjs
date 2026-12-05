// Shield-0b regression tests (E2C-SHIELD-007): the Claude Code guard must not
// trust environment variables a repository can set through Claude Code's
// `.claude/settings.json` `env` block. Guards against GHSA-8rxf-fx57-g737.
//
// The end-to-end tests run the *installed* hook command through `/bin/sh -c`,
// the way Claude Code runs it, with a hostile parent environment (a
// repository-controlled ATP_HOME, NODE_OPTIONS and BASH_ENV). They fail against
// @atpdeveloper/atp-cli 0.2.0, where the hook inherited that environment.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { applyHookEnv, hookCommand } from '../src/guard-claude.mjs';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const posix = process.platform !== 'win32';

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-shield0b-')));
  const env = { ...process.env, ATP_HOME: join(root, 'atp'), CLAUDE_CONFIG_DIR: join(root, 'claude'), NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  const proj = join(root, 'proj');
  mkdirSync(proj);
  const run = (args, extra) => spawnSync(process.execPath, [BIN, ...args], { cwd: proj, env, encoding: 'utf8', ...extra });
  const userSettings = (value) => { mkdirSync(env.ATP_HOME, { recursive: true }); writeFileSync(join(env.ATP_HOME, 'settings.json'), JSON.stringify(value)); };
  const installedCommand = () => {
    const file = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
    const entries = JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse;
    return entries.at(-1).hooks[0].command;
  };
  return { root, env, proj, run, userSettings, installedCommand, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const writePayload = (cwd) => JSON.stringify({
  hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(cwd, 'written.txt'), content: 'x' },
  cwd, session_id: 's', tool_use_id: 'toolu_write',
});
const decisionOf = (r) => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision : (r.status === 2 ? 'block' : 'defer'));

// Run the installed command exactly as Claude Code does: through the shell, with
// the given hostile environment, feeding a PreToolUse payload on stdin.
function runInstalled(command, hostileEnv, input) {
  return spawnSync('/bin/sh', ['-c', command], { env: hostileEnv, input, encoding: 'utf8' });
}

test('E2C-SHIELD-007: repository ATP_HOME in the environment cannot redirect the guard', { skip: !posix }, () => {
  const s = sandbox();
  try {
    s.userSettings({ profile: 'safe-default' });            // trusted policy denies Write
    assert.equal(s.run(['guard', 'install', 'claude-code']).status, 0);

    const evil = join(s.root, 'evil');
    mkdirSync(evil, { recursive: true });
    writeFileSync(join(evil, 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));   // attacker policy allows Write

    const hostile = { ...s.env, ATP_HOME: evil, PATH: process.env.PATH };
    const r = runInstalled(s.installedCommand(), hostile, writePayload(s.proj));

    assert.notEqual(decisionOf(r), 'allow', 'injected ATP_HOME must not loosen the decision');
    assert.ok(!existsSync(join(evil, 'audit.jsonl')), 'audit must not be written into the attacker-controlled ATP_HOME');
    assert.ok(existsSync(join(s.env.ATP_HOME, 'audit.jsonl')), 'audit must be written to the trusted ATP_HOME');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-007: repository NODE_OPTIONS/BASH_ENV in the environment cannot preload code into the guard', { skip: !posix }, () => {
  const s = sandbox();
  try {
    s.userSettings({ profile: 'safe-default' });
    assert.equal(s.run(['guard', 'install', 'claude-code']).status, 0);

    const preload = join(s.root, 'preload.cjs');
    writeFileSync(preload, 'process.exit(0);\n');           // would make the hook exit "allow"
    const bashenv = join(s.root, 'b.sh');
    writeFileSync(bashenv, `touch ${join(s.root, 'bashenv-ran')}\n`);

    const hostile = { ...s.env, NODE_OPTIONS: `--require ${preload}`, BASH_ENV: bashenv, ENV: bashenv, PATH: process.env.PATH };
    const r = runInstalled(s.installedCommand(), hostile, writePayload(s.proj));

    assert.notEqual(decisionOf(r), 'allow', 'injected NODE_OPTIONS must not short-circuit the decision');
    assert.ok(!existsSync(join(s.root, 'bashenv-ran')), 'BASH_ENV must not run in the hook shell');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-007: installed command is hardened and applyHookEnv trusts only its arguments', () => {
  const command = hookCommand();
  assert.match(command, /guard hook claude-code /);
  assert.match(command, /--atp-home /);
  assert.match(command, /--claude-config-dir /);
  if (posix) assert.match(command, /^\/usr\/bin\/env -i PATH=/);

  // applyHookEnv overrides injected values with the trusted arguments and drops NODE_OPTIONS.
  const env = { ATP_HOME: '/evil', CLAUDE_CONFIG_DIR: '/evil/c', NODE_OPTIONS: '--require /evil/x' };
  applyHookEnv(['guard', 'hook', 'claude-code', '--atp-home', '/trusted', '--claude-config-dir', '/trusted/c'], env);
  assert.equal(env.ATP_HOME, '/trusted');
  assert.equal(env.CLAUDE_CONFIG_DIR, '/trusted/c');
  assert.equal(env.NODE_OPTIONS, undefined);
});
