// Read-only local diagnostics. Never installs hooks or contacts a registry; the only
// program it runs is `claude --version`, to check that onFailure "block" is supported.
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadSettings } from './settings.mjs';
import { CLAUDE_EVENTS, CLAUDE_TOOLS, claudeStatus, commandExecutables, hookCommand, isServiceHookCommand } from './guard-claude.mjs';

/** First Claude Code version whose command hooks honour onFailure "block". */
export const MIN_CLAUDE_CODE = [2, 1, 295];

function claudeCodeVersion() {
  try {
    const result = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout ?? '');
    return match ? match.slice(1, 4).map(Number) : null;
  } catch {
    return null;
  }
}
const atLeast = (v, min) => v[0] !== min[0] ? v[0] > min[0] : v[1] !== min[1] ? v[1] > min[1] : v[2] >= min[2];

/** Problems with one scope's ATP hook registration, or [] when it is current. */
function claudeProblems(status) {
  const problems = [];
  for (const [event, role] of Object.entries(CLAUDE_EVENTS)) {
    const entries = status.events[event];
    if (!entries.length) { problems.push(`no ${event} hook`); continue; }
    for (const entry of entries) {
      if (!entry.matchesAll) problems.push(`${event} matcher "${entry.matcher}" does not match every tool`);
      for (const hook of entry.hooks) {
        if (role === 'block' && hook.onFailure !== 'block') problems.push(`${event} hook lacks onFailure "block"`);
        const missing = commandExecutables(hook.command).filter((file) => !existsSync(file));
        if (missing.length) problems.push(`${event} hook executable missing: ${missing.join(', ')}`);
        else if (hook.command !== hookCommand() && !(status.scope === 'managed' && isServiceHookCommand(hook.command))) problems.push(`${event} command differs from this CLI`);
      }
    }
  }
  return [...new Set(problems)];
}
import { paths } from './home.mjs';
import { plainText } from './plain-text.mjs';
import { readEntries } from './audit.mjs';
import { loadConfig } from 'atp-hermes-hook';
function packageVersion(name) {
  let dir = dirname(fileURLToPath(import.meta.resolve(name)));
  for (;;) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) {
      const p = JSON.parse(readFileSync(file, 'utf8'));
      if (p.name === name) return p.version;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error('Package metadata unavailable');
    dir = parent;
  }
}
/**
 * Claude Code tools this CLI denied because it has no class for them, read from the audit trail.
 * A tool the current table now covers is left out, so the list empties after an upgrade that adds it.
 * Returns [{ tool, count, last }], most frequent first. Never throws: doctor stays read-only and usable.
 */
export function unknownClaudeTools() {
  const seen = new Map();
  let entries;
  try { entries = readEntries(); } catch { return []; }
  for (const e of entries) {
    if (!e || e.__invalid || e.kind !== 'decision' || e.source !== 'claude-code') continue;
    if (typeof e.tool !== 'string' || typeof e.reason !== 'string' || !e.reason.includes('unknown_action_type')) continue;
    if (Object.hasOwn(CLAUDE_TOOLS, e.tool)) continue;
    const row = seen.get(e.tool) ?? { tool: e.tool, count: 0, last: '' };
    row.count += 1;
    if (typeof e.ts === 'string' && e.ts > row.last) row.last = e.ts;
    seen.set(e.tool, row);
  }
  return [...seen.values()].sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));
}

export function doctor({ cwd = process.cwd() } = {}) {
  const checks = [];
  const add = (id, status, message, next = null) => checks.push({ id, status, message, next });
  const nodeOk = Number(process.versions.node.split('.')[0]) >= 20;
  add('node', nodeOk ? 'pass' : 'fail', `Node ${process.versions.node}`, nodeOk ? null : 'Use Node 20 or newer.');
  for (const [name, major, minor] of [['atp-sdk', 6, 0], ['atp-profiles', 3, 0], ['atp-hermes-hook', 0, 2]]) {
    try {
      const version = packageVersion(name);
      const parts = version.split('.').map(Number);
      const compatible = parts[0] === major && parts[1] >= minor && (name !== 'atp-hermes-hook' || parts[1] > 2 || parts[2] >= 1);
      add(name, compatible ? 'pass' : 'fail', `${name} ${version}`, compatible ? null : 'Update the CLI and rerun doctor.');
    } catch { add(name, 'fail', `${name}: package metadata unavailable`, 'Reinstall the CLI and rerun doctor.'); }
  }
  try { const s = loadSettings(cwd); add('settings', 'pass', `Profile ${s.profile}; state ${s.state}`); }
  catch { add('settings', 'fail', 'ATP settings are invalid or unreadable.', 'Check user and project .atp/settings.json using atp profile list.'); }
  let installed = false;
  let claudeInstalled = false;
  for (const scope of ['user', 'project', 'local', 'managed']) {
    try {
      const s = claudeStatus(scope, cwd);
      if (s.disableAllHooks && scope !== 'managed') {
        add('claude-disable-all-hooks', 'fail', `Claude ${scope} settings set disableAllHooks, which turns off ATP hooks that are not managed.`, `Remove disableAllHooks from ${s.file}, or install ATP in managed settings (atp guard install claude-code --scope managed).`);
      }
      if (s.installed) {
        installed = true;
        claudeInstalled = true;
        const problems = claudeProblems(s);
        add(`claude-${scope}`, problems.length ? 'fail' : 'warn',
          problems.length ? `Claude ${scope}: ${problems.join('; ')}.` : `Claude ${scope}: ATP hooks registered for every tool with onFailure block; live execution unverified.`,
          `Run atp guard install claude-code --scope ${scope}, restart Claude Code, then test an allowed and a blocked action.`);
      }
    } catch { add(`claude-${scope}`, 'fail', `Claude ${scope} settings are invalid or unreadable.`, 'Repair the settings JSON before installing a guard.'); }
  }
  if (claudeInstalled) {
    const version = claudeCodeVersion();
    if (!version) add('claude-version', 'warn', 'Claude Code version unknown (claude --version unavailable); onFailure "block" needs 2.1.295 or later.', 'Check the version Claude Code reports.');
    else if (!atLeast(version, MIN_CLAUDE_CODE)) add('claude-version', 'fail', `Claude Code ${version.join('.')} ignores onFailure "block": a missing, failing or timed-out ATP hook lets the tool call run.`, 'Upgrade Claude Code to 2.1.295 or later.');
    else add('claude-version', 'pass', `Claude Code ${version.join('.')} supports onFailure "block".`);
  }
  // MCP tools come from servers the user installed, so no CLI release can classify them: they are the
  // user's to class. A built-in tool the table lacks is a gap in this CLI. Report the two apart.
  const unknown = unknownClaudeTools();
  const list = (rows) => `${rows.slice(0, 8).map(u => `${plainText(u.tool.slice(0, 64))} (${u.count})`).join(', ')}${rows.length > 8 ? `, and ${rows.length - 8} more` : ''}`;
  const builtin = unknown.filter(u => !u.tool.startsWith('mcp__'));
  const mcp = unknown.filter(u => u.tool.startsWith('mcp__'));
  if (builtin.length) {
    add('unknown-tools', 'warn', `Claude Code tools this CLI does not classify, so the profile's unknown-action rule decided them: ${list(builtin)}.`,
      'Update the CLI. If a tool is still listed, report its name so it can be classified.');
  }
  if (mcp.length) {
    add('unknown-mcp-tools', 'warn', `MCP tools with no class of their own, so the profile's unknown-action rule decided them: ${list(mcp)}.`,
      'Nothing is wrong if that rule is what you want. To decide one differently, set its class under "tools" in ~/.atp/settings.json.');
  }
  if (existsSync(paths.hermesConfig())) {
    installed = true;
    try {
      loadConfig(paths.hermesConfig());
      add('hermes', 'warn', 'CLI Hermes policy is valid; profile YAML, consent, restart and live enforcement are unverified.', 'Follow examples/hermes-hook: confirm matcher .* and fail_closed, then test read, terminal and execute_code.');
    } catch { add('hermes', 'fail', 'CLI Hermes policy is invalid or unreadable.', 'Review ~/.atp/hermes-hook.json (or ATP_HOME) before reinstalling.'); }
  }
  if (!installed) add('guards', 'warn', 'No CLI-managed guard found. A standalone Hermes installation may exist separately.', 'For Hermes, follow the atp-hermes-hook setup walkthrough; for Claude, run atp guard install claude-code.');
  add('live-enforcement', 'unverified', 'No live tool call was performed. Configuration checks do not prove protection.', 'In a disposable test profile, confirm one allowed read and blocked terminal, write and alternate execution calls.');
  const ok = !checks.some(c => c.status === 'fail');
  return { ok, data: { checks, liveEnforcement: 'unverified', readOnly: true }, text: ['ATP doctor — local checks', ...checks.map(c => `${c.status.toUpperCase()}  ${c.message}${c.next ? `\n  Next: ${c.next}` : ''}`), 'No files changed. No network requests. Ran only claude --version.'].join('\n') };
}
