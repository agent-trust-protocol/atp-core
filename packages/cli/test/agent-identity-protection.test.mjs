// An agent's own identity file (create-atp-agent starters save it as <project>/.atp/identity.json)
// holds secret keys, so Claude Code's file tools may not read it, and the trusted ATP settings may
// never be the project's own .atp/settings.json (which may only tighten them).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decideClaude, pathContext } from '../src/guard-claude.mjs';
import { composeSettings, loadSettings, SettingsError } from '../src/settings.mjs';
import { hookContext } from '../src/service/client.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'atp-agent-id-')));

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

/** A project with a starter-style agent identity, and a separate ATP home for the user. */
function world() {
  const root = tmp();
  const project = join(root, 'my-agent');
  mkdirSync(join(project, '.atp'), { recursive: true, mode: 0o700 });
  writeFileSync(join(project, '.atp', 'identity.json'), '{"secret":"agent key"}', { mode: 0o600 });
  mkdirSync(join(project, 'src'), { recursive: true });
  const home = join(root, 'atp-home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return { root, project, home, done: () => rmSync(root, { recursive: true, force: true }) };
}

const devMode = () => composeSettings({ file: '/trusted/settings.json', value: { profile: 'dev-mode' } }, { file: '/p/.atp/settings.json', value: undefined });
const call = (tool, input, cwd) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd, permission_mode: 'default' });

test('file tools may not read or write a project agent identity', () => {
  const w = world();
  try {
    withEnv({ ATP_HOME: w.home }, () => {
      const settings = devMode();
      const decide = (tool, input) => decideClaude(call(tool, input, w.project), settings);
      for (const [tool, input] of [
        ['Read', { file_path: join(w.project, '.atp', 'identity.json') }],
        ['Read', { file_path: '.atp/identity.json' }],
        ['Write', { file_path: join(w.project, '.atp', 'identity.json'), content: '{}' }],
        ['Edit', { file_path: '.atp/identity.json', old_string: 'a', new_string: 'b' }],
        ['Grep', { pattern: 'secret', path: join(w.project, '.atp') }],
        ['Grep', { pattern: 'secret', path: w.project }],
        ['Grep', { pattern: 'secret' }],
      ]) {
        const result = decide(tool, input);
        assert.equal(result.decision, 'deny', `${tool} ${JSON.stringify(input)} must be denied`);
        assert.match(result.reason, /protected_path_agent_identity/);
      }
      // Ordinary project files stay governed by the profile alone.
      assert.equal(decide('Read', { file_path: join(w.project, 'src', 'index.js') }).decision, 'allow');
      assert.equal(decide('Grep', { pattern: 'x', path: join(w.project, 'src') }).decision, 'allow');
    });
  } finally { w.done(); }
});

test('a symlink to the agent identity is followed', async () => {
  const { symlinkSync } = await import('node:fs');
  const w = world();
  try {
    symlinkSync(join(w.project, '.atp', 'identity.json'), join(w.project, 'notes.txt'));
    withEnv({ ATP_HOME: w.home }, () => {
      const result = decideClaude(call('Read', { file_path: join(w.project, 'notes.txt') }, w.project), devMode());
      assert.equal(result.decision, 'deny');
      assert.match(result.reason, /protected_path_agent_identity/);
    });
  } finally { w.done(); }
});

test('service mode: the hook reports Grep roots that hold an agent identity', () => {
  const w = world();
  try {
    withEnv({ ATP_HOME: w.home }, () => {
      const context = hookContext(call('Grep', { pattern: 'secret' }, w.project));
      assert.deepEqual(context.agentIdentityRoots, [w.project]);
      const none = hookContext(call('Grep', { pattern: 'x', path: join(w.project, 'src') }, w.project));
      assert.deepEqual(none.agentIdentityRoots, []);
    });
  } finally { w.done(); }
});

test('ATP_HOME may not be the project .atp folder: the trusted settings would be the project layer', () => {
  const w = world();
  try {
    writeFileSync(join(w.project, '.atp', 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));
    withEnv({ ATP_HOME: join(w.project, '.atp') }, () => {
      assert.throws(() => loadSettings(w.project), (error) => error instanceof SettingsError && /project layer/.test(error.message));
      const blocked = decideClaudeViaHook(w.project);
      assert.equal(blocked, 2, 'the hook blocks rather than trust the project file');
    });
    // The same project with the user's own ATP home works.
    withEnv({ ATP_HOME: w.home }, () => {
      assert.equal(loadSettings(w.project).project?.profile, 'dev-mode');
    });
  } finally { w.done(); }
});

function decideClaudeViaHook(cwd) {
  // Runs the installed hook entry point exactly as Claude Code does, in local mode.
  const { spawnSync } = require('node:child_process');
  const bin = new URL('../bin/atp.mjs', import.meta.url).pathname;
  const run = spawnSync(process.execPath, [bin, 'guard', 'hook', 'claude-code'], {
    input: JSON.stringify(call('Read', { file_path: join(cwd, 'README.md') }, cwd)),
    cwd,
    env: { ...process.env, NO_COLOR: '1' },
    encoding: 'utf8',
  });
  return run.status;
}

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

test('the default ATP home is still fine when Claude Code runs from the home folder', () => {
  const w = world();
  try {
    const fakeHome = join(w.root, 'user');
    mkdirSync(join(fakeHome, '.atp'), { recursive: true, mode: 0o700 });
    withEnv({ ATP_HOME: '', HOME: fakeHome }, () => {
      delete process.env.ATP_HOME;
      assert.doesNotThrow(() => loadSettings(fakeHome));
    });
  } finally { w.done(); }
});

test('pathContext exposes the agent identity check used for Grep roots', () => {
  const w = world();
  try {
    const ctx = pathContext();
    assert.equal(ctx.agentIdentityUnder(w.project), true);
    assert.equal(ctx.agentIdentityUnder(join(w.project, '.atp')), true);
    assert.equal(ctx.agentIdentityUnder(join(w.project, 'src')), false);
  } finally { w.done(); }
});
