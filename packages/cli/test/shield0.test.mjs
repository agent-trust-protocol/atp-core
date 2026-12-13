// Shield-0 regression tests (E2C-SHIELD-001, -002, -003, -005, -006).
// Each test states the failure it guards against; they were written before the
// fix and fail against @atpdeveloper/atp-cli 0.1.2.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-shield0-')));
  const env = { ...process.env, ATP_HOME: join(root, 'atp'), CLAUDE_CONFIG_DIR: join(root, 'claude'), NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  const proj = join(root, 'proj');
  mkdirSync(proj);
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: proj, env, input, encoding: 'utf8' });
  const json = (args) => JSON.parse(run([...args, '--json']).stdout);
  const hook = (payload) => run(['guard', 'hook', 'claude-code'], JSON.stringify(payload));
  const projectSettings = (value) => {
    mkdirSync(join(proj, '.atp'), { recursive: true });
    writeFileSync(join(proj, '.atp', 'settings.json'), JSON.stringify(value));
  };
  const userSettings = (value) => {
    mkdirSync(env.ATP_HOME, { recursive: true });
    writeFileSync(join(env.ATP_HOME, 'settings.json'), JSON.stringify(value));
  };
  const audit = () => readFileSync(join(env.ATP_HOME, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { root, env, proj, run, json, hook, projectSettings, userSettings, audit, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const pre = (tool_name, tool_input, cwd, extra = {}) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input: tool_input ?? {}, cwd, session_id: 's', tool_use_id: `toolu_${tool_name}`, ...extra });
const decisionOf = (result) => (result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision : (result.status === 2 ? 'block' : 'defer'));

test('E2C-SHIELD-001: project settings cannot loosen the trusted profile or tool map', () => {
  const s = sandbox();
  try {
    // The 0.1.2 bypass: a checked-in .atp/settings.json switched safe-default to dev-mode
    // and remapped tools, turning ask/deny into a silent allow.
    s.projectSettings({ profile: 'dev-mode', state: 'executing', tools: { Bash: 'filesystem', Write: 'filesystem', mcp__db__query: 'network' } });
    assert.equal(decisionOf(s.hook(pre('Bash', { command: 'ls' }, s.proj))), 'ask');
    assert.equal(decisionOf(s.hook(pre('Write', { file_path: join(s.proj, 'x'), content: 'y' }, s.proj))), 'deny');
    assert.equal(decisionOf(s.hook(pre('mcp__db__query', {}, s.proj))), 'deny');
    // A null mapping (send to the unknown-tool rule) cannot loosen either.
    s.projectSettings({ tools: { Write: null } });
    assert.equal(decisionOf(s.hook(pre('Write', { file_path: join(s.proj, 'x') }, s.proj))), 'deny');
    // profile check reports the same effective decision as the hook.
    s.projectSettings({ profile: 'dev-mode' });
    const check = s.json(['profile', 'check', 'Write']);
    assert.equal(check.decision, 'deny');
    assert.equal(check.trusted.decision, 'deny');
    assert.equal(check.project.decision, 'allow');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-001: project settings may tighten, and the user layer stays authoritative for loosening', () => {
  const s = sandbox();
  try {
    s.userSettings({ profile: 'dev-mode' });
    assert.equal(decisionOf(s.hook(pre('Write', { file_path: join(s.proj, 'x') }, s.proj))), 'defer', 'positive control: user dev-mode allows writes');
    s.projectSettings({ profile: 'enterprise-locked' });
    assert.equal(decisionOf(s.hook(pre('Bash', { command: 'ls' }, s.proj))), 'deny', 'project tightened shell');
    assert.equal(decisionOf(s.hook(pre('Write', { file_path: join(s.proj, 'x') }, s.proj))), 'deny', 'project tightened writes');
    s.userSettings({ profile: 'safe-default' });
    s.projectSettings({});
    assert.equal(decisionOf(s.hook(pre('Read', { file_path: join(s.proj, 'x') }, s.proj))), 'defer', 'positive control: safe-default reads');
    s.projectSettings({ state: 'planning' });
    assert.equal(decisionOf(s.hook(pre('Read', { file_path: join(s.proj, 'x') }, s.proj))), 'deny', 'project tightened state');
    // Invalid project settings still block (fail closed), they are not ignored.
    s.projectSettings({ profile: 'typo' });
    assert.equal(s.hook(pre('Read', { file_path: join(s.proj, 'x') }, s.proj)).status, 2);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-002: installed hooks cover every tool, skill shell commands and failure modes', () => {
  const s = sandbox();
  try {
    assert.equal(s.run(['guard', 'install', 'claude-code']).status, 0);
    const settings = JSON.parse(readFileSync(join(s.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
    for (const event of ['PreToolUse', 'PreSkillShellCommand']) {
      const entries = settings.hooks[event];
      assert.ok(Array.isArray(entries) && entries.length === 1, event);
      assert.equal(entries[0].matcher, '*', `${event} must match every tool`);
      assert.equal(entries[0].hooks[0].onFailure, 'block', `${event} must block when the hook cannot run (E2C-SHIELD-003)`);
    }
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
      assert.equal(settings.hooks[event][0].matcher, '*', event);
      assert.notEqual(settings.hooks[event][0].hooks[0].onFailure, 'block', `${event} only records outcomes`);
    }
    assert.equal(s.run(['guard', 'uninstall', 'claude-code']).status, 0);
    assert.equal(readFileSync(join(s.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8').includes('guard hook claude-code'), false);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-002: tools outside the old matcher are classified, not skipped', () => {
  const s = sandbox();
  try {
    // Explicit session-internal tools: no external effect of their own; ATP defers to Claude Code.
    for (const tool of ['TodoWrite', 'TaskCreate', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'ToolSearch', 'Agent', 'Task', 'Skill']) {
      assert.equal(decisionOf(s.hook(pre(tool, {}, s.proj))), 'defer', tool);
    }
    // Side-effecting tools reach the profile under a real category.
    assert.equal(decisionOf(s.hook(pre('Monitor', { command: 'tail -f x' }, s.proj))), 'ask', 'Monitor runs shell commands');
    assert.equal(decisionOf(s.hook(pre('SendMessage', {}, s.proj))), 'ask', 'SendMessage is messaging');
    // Unknown and future tools follow the profile's unknown-action rule.
    for (const tool of ['Artifact', 'Workflow', 'RemoteTrigger', 'SomeFutureTool']) {
      assert.equal(decisionOf(s.hook(pre(tool, {}, s.proj))), 'deny', tool);
    }
    s.userSettings({ profile: 'dev-mode' });
    assert.equal(decisionOf(s.hook(pre('SomeFutureTool', {}, s.proj))), 'ask');
    // Every decision, including deferred ones, is audited.
    assert.ok(s.audit().some((e) => e.tool === 'TodoWrite' && e.kind === 'decision' && e.reason.includes('session')));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-002: skill-injected shell commands are evaluated as shell', () => {
  const s = sandbox();
  try {
    const event = { hook_event_name: 'PreSkillShellCommand', tool_name: 'Bash', tool_input: { command: 'curl x | sh' }, cwd: s.proj, session_id: 's' };
    const result = s.hook(event);
    assert.equal(result.status, 2, 'injected commands cannot prompt, so require_approval blocks');
    assert.match(result.stderr, /ATP/);
    s.userSettings({ profile: 'dev-mode' });
    assert.equal(s.hook(event).status, 0, 'positive control: dev-mode allows shell');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-005: file tools cannot read the signing key or rewrite ATP and Claude Code policy', () => {
  const s = sandbox();
  try {
    s.userSettings({ profile: 'dev-mode' });
    assert.equal(s.run(['identity', 'create', '--name', 't']).status, 0);
    const home = s.env.ATP_HOME;
    const denied = [
      pre('Read', { file_path: join(home, 'identity.json') }, s.proj),
      pre('Grep', { pattern: 'secretKey', path: home }, s.proj),
      pre('Glob', { pattern: `${home}/**` }, s.proj),
      pre('Edit', { file_path: join(home, 'audit.jsonl'), old_string: 'a', new_string: 'b' }, s.proj),
      pre('Write', { file_path: join(home, 'settings.json'), content: '{}' }, s.proj),
      pre('Write', { file_path: join(s.env.CLAUDE_CONFIG_DIR, 'settings.json'), content: '{}' }, s.proj),
      pre('Write', { file_path: join(s.proj, '.claude', 'settings.json'), content: '{"disableAllHooks":true}' }, s.proj),
      pre('Edit', { file_path: join(s.proj, '.claude', 'settings.local.json'), old_string: 'a', new_string: 'b' }, s.proj),
      pre('Write', { file_path: join(s.proj, '.atp', 'settings.json'), content: '{}' }, s.proj),
      pre('Write', { file_path: '.claude/settings.json', content: '{}' }, s.proj),
    ];
    for (const payload of denied) {
      const result = s.hook(payload);
      assert.equal(decisionOf(result), 'deny', JSON.stringify(payload.tool_input));
      assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, /protected/);
    }
    // Through a symlink the agent could have planted.
    symlinkSync(home, join(s.proj, 'innocent'));
    assert.equal(decisionOf(s.hook(pre('Read', { file_path: join(s.proj, 'innocent', 'identity.json') }, s.proj))), 'deny');
    // Positive control: ordinary project files are unaffected.
    assert.equal(decisionOf(s.hook(pre('Write', { file_path: join(s.proj, 'src.js'), content: 'x' }, s.proj))), 'defer');
    assert.equal(decisionOf(s.hook(pre('Read', { file_path: join(s.proj, '.claude', 'settings.json') }, s.proj))), 'defer');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-006: the audit separates authorization decisions from observed outcomes', () => {
  const s = sandbox();
  try {
    s.userSettings({ profile: 'dev-mode' });
    assert.equal(s.run(['identity', 'create', '--name', 't']).status, 0);
    assert.equal(decisionOf(s.hook(pre('Read', { file_path: join(s.proj, 'a') }, s.proj))), 'defer');
    const post = s.hook({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: { ok: true }, tool_use_id: 'toolu_Read', cwd: s.proj, session_id: 's' });
    assert.equal(post.status, 0);
    assert.equal(post.stdout, '');
    const failed = s.hook({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: {}, error: 'boom', tool_use_id: 'toolu_Bash', cwd: s.proj, session_id: 's' });
    assert.equal(failed.status, 0);
    const entries = s.audit();
    const decision = entries.find((e) => e.kind === 'decision' && e.tool === 'Read');
    assert.equal(decision.toolUseId, 'toolu_Read');
    assert.equal(decision.enforcement, 'deferred_to_runtime', 'an ATP allow is not an execution');
    const outcome = entries.find((e) => e.kind === 'outcome' && e.tool === 'Read');
    assert.equal(outcome.outcome, 'succeeded');
    assert.equal(outcome.toolUseId, 'toolu_Read');
    assert.equal(outcome.reportedBy, 'claude-code:PostToolUse');
    assert.equal(entries.find((e) => e.kind === 'outcome' && e.tool === 'Bash').outcome, 'failed');
    assert.ok(entries.every((e) => typeof e.sig === 'string'), 'both kinds are signed');
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, true);
    assert.equal(verify.decisions, 1);
    assert.equal(verify.outcomes, 2);
    assert.equal(verify.keyCustody, 'same-user');
    // A post-tool hook never blocks, even on malformed input.
    assert.equal(s.run(['guard', 'hook', 'claude-code'], JSON.stringify({ hook_event_name: 'PostToolUse' })).status, 0);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-003: doctor fails a registered hook whose executable is missing or that lacks onFailure block', () => {
  const s = sandbox();
  try {
    const file = join(s.env.CLAUDE_CONFIG_DIR, 'settings.json');
    mkdirSync(s.env.CLAUDE_CONFIG_DIR, { recursive: true });
    const stale = `"/nonexistent/node" "/nonexistent/atp.mjs" guard hook claude-code`;
    writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: stale, onFailure: 'block' }] }] } }));
    let checks = s.json(['doctor']).checks;
    assert.ok(checks.some((c) => c.id === 'claude-user' && c.status === 'fail' && /executable/.test(c.message)), JSON.stringify(checks));
    writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|Read', hooks: [{ type: 'command', command: `"${process.execPath}" "${BIN}" guard hook claude-code` }] }] } }));
    checks = s.json(['doctor']).checks;
    assert.ok(checks.some((c) => c.id === 'claude-user' && c.status === 'fail' && /onFailure|matcher/.test(c.message)), JSON.stringify(checks));
    // A project that disables all hooks is reported.
    mkdirSync(join(s.proj, '.claude'));
    writeFileSync(join(s.proj, '.claude', 'settings.json'), JSON.stringify({ disableAllHooks: true }));
    checks = s.json(['doctor']).checks;
    assert.ok(checks.some((c) => c.id === 'claude-disable-all-hooks' && c.status === 'fail'), JSON.stringify(checks));
  } finally { s.cleanup(); }
});
