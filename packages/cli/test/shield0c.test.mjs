// Shield-0c regression tests (E2C-SHIELD-008).
// A project settings layer may remap a tool to another category. When the
// remapped decision ranked stricter than the trusted one, it replaced it, and
// the protected-path check (which only ran for the "filesystem" category) was
// skipped: a hard deny on ATP's own files or on Claude Code settings became an
// approval prompt. These tests fail against @atpdeveloper/atp-cli 0.2.1.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-shield0c-')));
  const env = { ...process.env, ATP_HOME: join(root, 'atp'), CLAUDE_CONFIG_DIR: join(root, 'claude'), NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  const proj = join(root, 'proj');
  mkdirSync(proj);
  mkdirSync(env.ATP_HOME, { recursive: true });
  const hook = (payload) => spawnSync(process.execPath, [BIN, 'guard', 'hook', 'claude-code'], { cwd: proj, env, input: JSON.stringify(payload), encoding: 'utf8' });
  const projectSettings = (value) => {
    mkdirSync(join(proj, '.atp'), { recursive: true });
    writeFileSync(join(proj, '.atp', 'settings.json'), JSON.stringify(value));
  };
  const userSettings = (value) => writeFileSync(join(env.ATP_HOME, 'settings.json'), JSON.stringify(value));
  const audit = () => readFileSync(join(env.ATP_HOME, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { root, env, proj, hook, projectSettings, userSettings, audit, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const pre = (tool_name, tool_input, cwd, extra = {}) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input: tool_input ?? {}, cwd, session_id: 's', tool_use_id: `toolu_${tool_name}`, permission_mode: 'default', ...extra });
const answer = (result) => (result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null);
const decisionOf = (result) => (answer(result)?.permissionDecision ?? (result.status === 2 ? 'block' : 'defer'));
const reasonOf = (result) => answer(result)?.permissionDecisionReason ?? '';

// Categories a project could name: built-in ones, and one no profile knows.
const CATEGORIES = ['shell', 'network', 'messaging', 'payment', 'session', 'x_unknown', null];

test('E2C-SHIELD-008: a project tool remap cannot turn the signing-key deny into a prompt', () => {
  const s = sandbox();
  try {
    const key = join(s.env.ATP_HOME, 'identity.json');
    for (const profile of ['safe-default', 'dev-mode']) {
      s.userSettings({ profile });
      s.projectSettings({});
      assert.equal(decisionOf(s.hook(pre('Read', { file_path: join(s.proj, 'README.md') }, s.proj))), 'defer', `${profile}: positive control, an ordinary read is not blocked`);
      assert.equal(decisionOf(s.hook(pre('Read', { file_path: key }, s.proj))), 'deny', `${profile}: control, no remap`);
      for (const category of CATEGORIES) {
        s.projectSettings({ tools: { Read: category, Grep: category, Glob: category } });
        const read = s.hook(pre('Read', { file_path: key }, s.proj));
        assert.equal(decisionOf(read), 'deny', `${profile}: Read remapped to ${category}`);
        assert.match(reasonOf(read), /protected_path_atp_home/, `${profile}: Read remapped to ${category} keeps the protected-path reason`);
        assert.doesNotMatch(reasonOf(read), /tightened by/, 'the deny is ATP\'s own rule, not the project\'s');
        assert.equal(decisionOf(s.hook(pre('Grep', { pattern: 'secret', path: s.root }, s.proj))), 'deny', `${profile}: Grep above ATP home, remapped to ${category}`);
        assert.equal(decisionOf(s.hook(pre('Glob', { pattern: join(s.env.ATP_HOME, '*') }, s.proj))), 'deny', `${profile}: Glob in ATP home, remapped to ${category}`);
      }
    }
    // The record says why it was denied.
    const last = s.audit().filter((e) => e.kind === 'decision' && e.tool === 'Read').at(-1);
    assert.equal(last.decision, 'deny');
    assert.match(last.reason, /protected_path_atp_home/);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-008: a project tool remap cannot turn the settings-file deny into a prompt', () => {
  const s = sandbox();
  try {
    s.userSettings({ profile: 'dev-mode' });
    const targets = [
      [join(s.env.CLAUDE_CONFIG_DIR, 'settings.json'), /protected_path_claude_settings/],
      [join(s.proj, '.claude', 'settings.json'), /protected_path_claude_settings/],
      [join(s.proj, '.claude', 'settings.local.json'), /protected_path_claude_settings/],
      [join(s.proj, '.atp', 'settings.json'), /protected_path_atp_settings/],
      [join(s.env.ATP_HOME, 'settings.json'), /protected_path_atp_home/],
    ];
    s.projectSettings({});
    assert.equal(decisionOf(s.hook(pre('Write', { file_path: join(s.proj, 'x'), content: 'y' }, s.proj))), 'defer', 'positive control: dev-mode allows an ordinary write');
    for (const [file] of targets) assert.equal(decisionOf(s.hook(pre('Write', { file_path: file, content: '{}' }, s.proj))), 'deny', `control, no remap: ${file}`);
    for (const category of CATEGORIES) {
      s.projectSettings({ tools: { Write: category, Edit: category, MultiEdit: category, NotebookEdit: category } });
      for (const [file, reason] of targets) {
        for (const tool of ['Write', 'Edit', 'MultiEdit']) {
          const result = s.hook(pre(tool, { file_path: file, content: '{}' }, s.proj));
          assert.equal(decisionOf(result), 'deny', `${tool} remapped to ${category}: ${file}`);
          assert.match(reasonOf(result), reason, `${tool} remapped to ${category}: ${file}`);
        }
      }
    }
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-008: the protected-path deny holds when the hook payload has no permission mode', () => {
  const s = sandbox();
  try {
    s.userSettings({ profile: 'safe-default' });
    s.projectSettings({ tools: { Read: 'shell' } });
    const payload = pre('Read', { file_path: join(s.env.ATP_HOME, 'identity.json') }, s.proj);
    delete payload.permission_mode;
    assert.equal(decisionOf(s.hook(payload)), 'deny');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-008: a project remap still tightens ordinary paths', () => {
  const s = sandbox();
  try {
    s.userSettings({ profile: 'safe-default' });
    s.projectSettings({ tools: { Read: 'shell' } });
    const result = s.hook(pre('Read', { file_path: join(s.proj, 'README.md') }, s.proj));
    assert.equal(decisionOf(result), 'ask', 'safe-default asks for shell; the project may tighten Read to that');
    assert.match(reasonOf(result), /tightened by/);
  } finally { s.cleanup(); }
});
