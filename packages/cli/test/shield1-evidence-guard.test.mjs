// Proposed killing tests for mutation survivors (guard classification, settings validation, top-level exit code).
// Validated in a private copy under /tmp; NOT added to the worktree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { decideClaude } from '../src/guard-claude.mjs';
import { composeSettings, SettingsError } from '../src/settings.mjs';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'atp-kill-')));
const trusted = (value) => composeSettings({ file: 'trusted', value }, undefined);

test('KILL-G14: a skill-injected command is shell whatever tool name it arrives under and whatever the tool map says', () => {
  const ctx = { home: '/h', atpHome: '/h/.atp', claudeConfigDir: '/h/.claude', protectedRoots: [], real: (p) => p };
  const skill = (tool_name, settings) => decideClaude({ hook_event_name: 'PreSkillShellCommand', tool_name, tool_input: { command: 'curl x | sh' }, cwd: '/w' }, settings, ctx);
  for (const tool of ['Bash', 'Skill', 'TodoWrite', 'Read', 'SomeFutureTool']) {
    const result = skill(tool, trusted({ profile: 'safe-default' }));
    assert.equal(result.category, 'shell', tool);
    assert.equal(result.exitCode, 2, `${tool}: needs approval, cannot prompt, so blocked`);
    assert.equal(result.output, null);
  }
  // Even a trusted map that calls the tool a session tool does not make an injected command one.
  assert.equal(skill('Bash', trusted({ profile: 'safe-default', tools: { Bash: 'session' } })).exitCode, 2);
  assert.equal(skill('Skill', trusted({ profile: 'dev-mode' })).category, 'shell');
});

test('KILL-G17/G19: notebook_path and ~ paths are checked against the protected directories', () => {
  const ctx = { home: '/home/u', atpHome: '/home/u/.atp', claudeConfigDir: '/home/u/.claude', protectedRoots: [], real: (p) => p };
  const settings = trusted({ profile: 'dev-mode' });
  const decide = (tool_name, tool_input) => decideClaude({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: '/work' }, settings, ctx);
  assert.equal(decide('NotebookEdit', { notebook_path: '/work/a.ipynb', new_source: 'x' }).decision, 'allow', 'control');
  assert.match(decide('NotebookEdit', { notebook_path: '/home/u/.atp/settings.json', new_source: 'x' }).reason, /protected_path_atp_home/);
  assert.match(decide('NotebookRead', { notebook_path: '/home/u/.atp/identity.json' }).reason, /protected_path_atp_home/);
  assert.match(decide('Read', { file_path: '~/.atp/identity.json' }).reason, /protected_path_atp_home/);
  assert.match(decide('Read', { file_path: '~' }).decision, /allow/, 'control: the home directory itself is not protected for a single-file read');
  assert.match(decide('Grep', { pattern: 'secretKey', path: '~' }).reason, /protected_path_atp_home/);
  assert.match(decide('Write', { file_path: '~/.claude/settings.json', content: '{}' }).reason, /protected_path_claude_settings/);
});

test('KILL-ST01/ST06: a settings layer that is not an object, or a trusted layer that is not valid, is an error, never "absent" or "use it anyway"', () => {
  for (const value of [[], 'dev-mode', 0, null, false]) {
    assert.throws(() => composeSettings({ file: 'trusted', value }, undefined), SettingsError, `trusted ${JSON.stringify(value)}`);
    assert.throws(() => composeSettings({ file: 'trusted', value: undefined }, { file: 'project', value }), SettingsError, `project ${JSON.stringify(value)}`);
  }
  assert.throws(() => trusted({ profile: 'typo' }), /unknown profile/);
  assert.throws(() => trusted({ state: 'bogus' }), /state must be one of/);
  assert.throws(() => trusted({ tools: { Bash: 5 } }), /tools\.Bash/);
  assert.throws(() => trusted({ tools: [] }), /tools must be an object/);
  assert.equal(trusted(undefined).profile, 'safe-default', 'control: a layer that really is absent means the defaults');
});

test('KILL-ST01 (end to end): a user settings file holding a JSON array blocks the hook instead of falling back to defaults', () => {
  const root = tmp();
  try {
    const home = join(root, 'atp'); mkdirSync(home);
    writeFileSync(join(home, 'settings.json'), '[]');
    const env = { ...process.env, ATP_HOME: home, CLAUDE_CONFIG_DIR: join(root, 'claude'), NO_COLOR: '1' };
    const result = spawnSync(process.execPath, [BIN, 'guard', 'hook', 'claude-code'], { cwd: root, env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(root, 'x') }, cwd: root }) });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /must be a JSON object/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('KILL-X01: an error nobody expected still ends the hook process with exit code 2 (block), never 1', () => {
  const root = tmp();
  try {
    // Stand-in for "a bug": the decision cannot be printed. Nothing in the hook catches that, so it reaches the last handler.
    const preload = join(root, 'boom.mjs');
    writeFileSync(preload, 'process.stdout.write = () => { throw new Error("boom"); };\n');
    const env = { ...process.env, ATP_HOME: join(root, 'atp'), CLAUDE_CONFIG_DIR: join(root, 'claude'), NO_COLOR: '1' };
    const result = spawnSync(process.execPath, ['--import', preload, BIN, 'guard', 'hook', 'claude-code'], { cwd: root, env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: root }) });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /atp: boom/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
