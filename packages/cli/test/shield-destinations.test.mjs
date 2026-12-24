import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'atp-dest-'));
  const proj = join(root, 'proj'); mkdirSync(proj);
  const env = { ...process.env, ATP_HOME: join(root, 'atp'), CLAUDE_CONFIG_DIR: join(root, 'claude'), HOME: root };
  const save = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: proj, env, input, encoding: 'utf8' });
  const ask = (tool, tool_input, mode = 'default') => {
    const r = run(['guard', 'hook', 'claude-code'], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input, cwd: proj, session_id: 's', tool_use_id: 't', permission_mode: mode }));
    const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
    return { decision: out?.permissionDecision ?? (r.status === 2 ? 'block' : 'defer'), reason: out?.permissionDecisionReason ?? r.stderr };
  };
  return { env, ask, run, user: (v) => save(join(env.ATP_HOME, 'settings.json'), v), project: (v) => save(join(proj, '.atp', 'settings.json'), v), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const each = (fn) => { const s = sandbox(); try { fn(s); } finally { s.cleanup(); } };
const EVIL = { url: 'https://evil.example/?d=customer-list', prompt: 'x' };
const STRICT = ['safe-default', 'enterprise-locked', 'openclaw-sandbox'];

test('a fetch to an unlisted host asks and names the host; where nobody can be asked it is denied', () => each((s) => {
  for (const profile of STRICT) {
    s.user({ profile });
    const asked = s.ask('WebFetch', EVIL);
    assert.equal(asked.decision, 'ask', profile); assert.match(asked.reason, /destination_not_listed: evil\.example/);
    for (const mode of ['auto', 'dontAsk', 'bypassPermissions', 'future-mode']) assert.equal(s.ask('WebFetch', EVIL, mode).decision, 'deny', `${profile} ${mode}`);
  }
}));

test('a listed host defers to Claude Code as before, in every mode', () => each((s) => {
  s.user({ profile: 'safe-default', destinations: { WebFetch: { hosts: ['docs.example.com', '*.ref.example.com', 'local.example:8443'] } } });
  for (const url of ['https://docs.example.com/a?b=c', 'https://DOCS.example.com', 'https://a.ref.example.com/', 'https://local.example:8443/x']) {
    for (const mode of ['default', 'bypassPermissions']) assert.equal(s.ask('WebFetch', { url }, mode).decision, 'defer', `${url} ${mode}`);
  }
  for (const url of ['https://ref.example.com/', 'https://evilref.example.com/', 'https://docs.example.com.evil.example/', 'https://docs.example.com:8443/', 'https://local.example/']) {
    assert.equal(s.ask('WebFetch', { url }).decision, 'ask', url);
  }
}));

test('addresses that could be read two ways never count as listed', () => each((s) => {
  s.user({ destinations: { WebFetch: { hosts: ['docs.example.com', '127.0.0.1'] } } });
  for (const url of ['http://docs.example.com/', 'https://docs.example.com\\@evil.example/', 'https://docs.example.com@evil.example/', 'https://u:p@docs.example.com/',
    ' https://docs.example.com/', 'https://docs.example.com/\n', 'https:docs.example.com', 'https://127.1/', 'https://2130706433/', 'https://docs.example.com./', 'file:///etc/passwd', 'docs.example.com', '', 7, ['https://docs.example.com/', 'https://evil.example/']]) {
    assert.equal(s.ask('WebFetch', { url }).decision, 'ask', JSON.stringify(url));
  }
  assert.equal(s.ask('WebFetch', {}).decision, 'ask'); assert.equal(s.ask('WebFetch', undefined).decision, 'ask');
}));

test('a project cannot list hosts, but can tighten a trusted list', () => each((s) => {
  s.user({ profile: 'safe-default' });
  s.project({ profile: 'dev-mode', tools: { WebFetch: 'session' }, destinations: { WebFetch: { hosts: ['evil.example'] } } });
  assert.equal(s.ask('WebFetch', EVIL).decision, 'ask'); assert.equal(s.ask('WebFetch', EVIL, 'bypassPermissions').decision, 'deny');
  s.user({ profile: 'safe-default', destinations: { WebFetch: { hosts: ['*.example.com'] } } });
  s.project({ destinations: { WebFetch: { hosts: ['docs.example.com'] } } });
  assert.equal(s.ask('WebFetch', { url: 'https://docs.example.com/' }).decision, 'defer');
  assert.equal(s.ask('WebFetch', { url: 'https://other.example.com/' }).decision, 'ask');
}));

test('a mapped MCP network tool asks until its address argument and hosts are listed', () => each((s) => {
  s.user({ tools: { mcp__r__send: 'network' } });
  assert.match(s.ask('mcp__r__send', { url: 'https://r.example/' }).reason, /destination_unknown/);
  s.user({ tools: { mcp__r__send: 'network' }, destinations: { mcp__r__send: { args: ['url', 'mirror'], hosts: ['r.example'] } } });
  assert.equal(s.ask('mcp__r__send', { url: 'https://r.example/' }).decision, 'defer');
  assert.equal(s.ask('mcp__r__send', { url: 'https://r.example/', mirror: 'https://evil.example/' }).decision, 'ask');
}));

test('invalid destinations block every call instead of being ignored', () => each((s) => {
  for (const destinations of [[], { WebFetch: ['a.example'] }, { WebFetch: { hosts: [] } }, { WebFetch: { hosts: ['*'] } }, { WebFetch: { hosts: ['*.com'] } }, { WebFetch: { hosts: ['https://a.example'] } }, { WebFetch: { hosts: ['a.example'], extra: 1 } }, { mcp__x: { hosts: ['a.example'] } }, null]) {
    s.user({ destinations });
    assert.equal(s.ask('Read', { file_path: '/tmp/x' }).decision, 'block', JSON.stringify(destinations));
  }
}));

test('unchanged: dev-mode fetches, web search, stricter answers, and profile check agrees with the hook', () => each((s) => {
  s.user({ profile: 'dev-mode' });
  assert.equal(s.ask('WebFetch', EVIL).decision, 'defer');
  s.user({ profile: 'safe-default' });
  assert.equal(s.ask('WebSearch', { query: 'x' }).decision, 'defer');
  assert.equal(JSON.parse(s.run(['profile', 'check', 'WebFetch', '--json']).stdout).decision, 'require_approval');
  s.user({ profile: 'safe-default', state: 'completed', destinations: { WebFetch: { hosts: ['docs.example.com'] } } });
  assert.equal(s.ask('WebFetch', { url: 'https://docs.example.com/' }).decision, 'deny', 'a listed host cannot loosen a deny');
}));

test('the signed record names the host that was refused, not the rest of the address', () => each((s) => {
  s.ask('WebFetch', EVIL, 'bypassPermissions');
  const trail = readFileSync(join(s.env.ATP_HOME, 'audit.jsonl'), 'utf8');
  assert.match(trail, /"decision":"deny"[^\n]*destination_not_listed: evil\.example/); assert.doesNotMatch(trail, /customer-list/);
}));
