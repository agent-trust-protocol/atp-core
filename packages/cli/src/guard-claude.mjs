// ATP guard for Claude Code hooks.
//
// Safety rule: ATP may only tighten Claude Code, never loosen it. A hook that
// returns permissionDecision "allow" makes Claude Code skip its own permission
// prompt, so an ATP "allow" returns nothing and leaves Claude Code's normal
// permission flow in charge. ATP "require_approval" becomes "ask", ATP "deny"
// becomes "deny", and any error exits 2 (Claude Code blocks the call). The
// installed hooks also set onFailure "block" so a hook that cannot start,
// exits with another code or times out blocks the call (Claude Code 2.1.295+).
import { existsSync, readFileSync, copyFileSync, realpathSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_PROFILES, evaluateActionWithProfile } from 'atp-profiles';
import { destinationReason } from './destinations.mjs';
import { atpHome, writeJson } from './home.mjs';

/**
 * Claude Code tool → ATP category. Filesystem tools also carry the access mode.
 * `session` tools have no external effect of their own (planning, task lists,
 * questions to the user, tool discovery) or only start work whose own tool calls
 * are hooked again (Agent/Task subagents, Skill shell via PreSkillShellCommand).
 * ATP records them and defers to Claude Code's own permissions. Every other
 * tool, including MCP tools and tools added by later Claude Code versions,
 * reaches the profile under its own name and so meets its unknown-action rule.
 * Tool names: https://code.claude.com/docs/en/tools-reference (checked 2026-12-03).
 */
export const CLAUDE_TOOLS = Object.freeze({
  Bash: { category: 'shell' },
  PowerShell: { category: 'shell' },
  Monitor: { category: 'shell' },
  Read: { category: 'filesystem', mode: 'read' },
  Glob: { category: 'filesystem', mode: 'read' },
  Grep: { category: 'filesystem', mode: 'read' },
  LSP: { category: 'filesystem', mode: 'read' },
  NotebookRead: { category: 'filesystem', mode: 'read' },
  Write: { category: 'filesystem', mode: 'write' },
  Edit: { category: 'filesystem', mode: 'write' },
  MultiEdit: { category: 'filesystem', mode: 'write' },
  NotebookEdit: { category: 'filesystem', mode: 'write' },
  WebFetch: { category: 'network' },
  WebSearch: { category: 'network' },
  SendMessage: { category: 'messaging' },
  PushNotification: { category: 'messaging' },
  SendUserFile: { category: 'messaging' },
  ...Object.fromEntries([
    'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'TaskOutput', 'BashOutput', 'KillShell',
    'ToolSearch', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'Agent', 'Task', 'Skill',
    'ListAgents', 'ListPlugins', 'ListSkills', 'SearchPlugins', 'SearchSkills',
    // A subagent's one final report to the agent that started it. It moves text inside the session and
    // reaches nothing outside; every tool call the subagent made to produce it was hooked on its own.
    'SubagentHandback',
  ].map((name) => [name, { category: 'session' }])),
});

/** Every tool call reaches ATP; classification happens here, not in the matcher. */
export const CLAUDE_MATCHER = '*';
export const HOOK_MARKER = 'guard hook claude-code';
/** Hook events ATP installs. `block` events decide; the others only record outcomes. */
export const CLAUDE_EVENTS = Object.freeze({ PreToolUse: 'block', PreSkillShellCommand: 'block', PostToolUse: 'record', PostToolUseFailure: 'record' });
const MATCH_ALL = new Set(['*', '', '.*']);

/**
 * Claude Code permission modes in which a hook 'ask' reaches the user as a prompt.
 * In other modes (auto, dontAsk, bypassPermissions, or a mode this version does not
 * know) an 'ask' may be resolved without the user, so ATP fails closed and denies.
 * Observed with Claude Code desktop: auto mode ran hook-'ask' Bash calls with no prompt.
 */
export const PROMPTING_MODES = Object.freeze(new Set(['default', 'plan', 'acceptEdits']));

const RANK = Object.freeze({ allow: 0, require_approval: 1, deny: 2 });

/** Decide one tool under one settings layer. Returns { decision, reason, category, mode, profile }. */
export function evaluateTool(tool, layer, input) {
  const override = Object.hasOwn(layer.tools, tool) ? layer.tools[tool] : undefined;
  const mapped = override === undefined ? CLAUDE_TOOLS[tool] : (override === null ? undefined : { category: override });
  const category = mapped?.category ?? tool; // unmapped tools reach the profile as their own name → unknown_action rule
  if (category === 'session') return { decision: 'allow', reason: 'session_tool', category, mode: undefined, profile: layer.profile };
  const profile = BUILTIN_PROFILES[layer.profile];
  let result = evaluateActionWithProfile(profile, { actionType: category, state: layer.state });
  if (result.decision !== 'deny' && mapped?.mode && !(profile.controls?.filesystem?.modes ?? []).includes(mapped.mode)) {
    result = { allowed: false, decision: 'deny', reason: `filesystem_${mapped.mode}_not_permitted` };
  }
  // "External traffic needs approval" is a promise the profile makes and the evaluator cannot
  // check, because it never sees the address. Applied only to an allow, so it only tightens.
  if (category === 'network' && result.decision === 'allow' && profile.controls?.network?.require_approval_for_external) {
    const reason = destinationReason(tool, layer, input);
    if (reason) result = { allowed: false, decision: 'require_approval', reason };
  }
  return { decision: result.decision, reason: result.reason, category, mode: mapped?.mode, profile: layer.profile };
}

/**
 * The effective decision: the trusted (user) layer, tightened but never
 * loosened by the project layer when one exists.
 */
export function effectiveDecision(tool, settings, input) {
  const trusted = evaluateTool(tool, settings, input);
  const project = settings.project ? evaluateTool(tool, settings.project, input) : null;
  const winner = project && RANK[project.decision] > RANK[trusted.decision] ? project : trusted;
  return { ...winner, trusted, project };
}

// ---- protected paths -------------------------------------------------------

const FOLD = platform() === 'darwin' || platform() === 'win32';
const norm = (p) => (FOLD ? p.toLowerCase() : p);
const inside = (root, target) => {
  const rel = relative(norm(root), norm(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** Resolve symlinks along the longest existing prefix of a path. */
function realish(path) {
  let head = path;
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail);
    } catch {
      const parent = dirname(head);
      if (parent === head) return path;
      tail.unshift(basename(head));
      head = parent;
    }
  }
}

function expand(value, cwd, home = homedir()) {
  let p = value;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = join(home, p.slice(1));
  return resolve(isAbsolute(p) ? p : resolve(cwd, p));
}

/** Directory a glob pattern searches from: everything before its first wildcard segment. */
function globBase(pattern, cwd, home) {
  const parts = pattern.split(/[\\/]/);
  const fixed = [];
  for (const part of parts) {
    if (/[*?[\]{}]/.test(part)) break;
    fixed.push(part);
  }
  const base = fixed.join('/') || (pattern.startsWith('/') ? '/' : '.');
  return expand(base, cwd, home);
}

const CLAUDE_SETTINGS_FILE = /(^|[\\/])\.claude[\\/]settings(\.local)?\.json$/i;
const ATP_PROJECT_SETTINGS = /(^|[\\/])\.atp[\\/]settings\.json$/i;
/** An agent's own identity file, as create-atp-agent starters save it: holds secret keys. */
const AGENT_IDENTITY_FILE = /(^|[\\/])\.atp[\\/]identity\.json$/i;

/** True when a directory holds an agent identity: <dir>/.atp/identity.json, or <dir> is that .atp folder. */
export function hasAgentIdentity(dir) {
  return existsSync(join(dir, '.atp', 'identity.json')) || (basename(dir) === '.atp' && existsSync(join(dir, 'identity.json')));
}

/**
 * Where paths are resolved. Locally this is the current process. The ATP
 * service decides for another OS user, cannot read that user's files, and so
 * receives the user's home directories and the symlink-resolved form of each
 * path from the hook (`real` then looks them up).
 */
export function pathContext() {
  const home = homedir();
  return {
    home,
    atpHome: resolve(atpHome()),
    claudeConfigDir: resolve(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')),
    protectedRoots: [],
    real: realish,
    agentIdentityUnder: hasAgentIdentity,
  };
}

/** The absolute paths a filesystem tool call would touch, before symlink resolution. */
export function pathCandidates(tool, input, cwd, home = homedir()) {
  const values = [];
  for (const key of ['file_path', 'notebook_path', 'path']) {
    if (typeof input?.[key] === 'string' && input[key] !== '') values.push(expand(input[key], cwd, home));
  }
  if (tool === 'Glob' && typeof input?.pattern === 'string') values.push(globBase(input.pattern, cwd, home));
  if ((tool === 'Grep' || tool === 'Glob') && !values.length) values.push(resolve(cwd));
  return values;
}

/**
 * A filesystem tool may not touch ATP's own state (the signing key, audit
 * trail and trusted settings), and may not write Claude Code or ATP settings
 * files that control these hooks. Returns a reason string or null.
 * This binds Claude Code's file tools only; see SECURITY limitations for shell.
 */
export function protectedPathReason(tool, mode, input, cwd, ctx = pathContext()) {
  const homes = [ctx.real(ctx.atpHome), ...ctx.protectedRoots.map((root) => ctx.real(root))];
  for (const raw of pathCandidates(tool, input, cwd, ctx.home)) {
    const target = ctx.real(raw);
    for (const home of homes) {
      if (inside(home, target)) return 'protected_path_atp_home';
      // A recursive content search rooted above ATP home would read the signing key.
      if (tool === 'Grep' && inside(target, home)) return 'protected_path_atp_home';
    }
    // An agent's identity file anywhere (a starter keeps it in <project>/.atp/): never read or written
    // by a file tool, and no content search rooted where one sits.
    if (AGENT_IDENTITY_FILE.test(raw) || AGENT_IDENTITY_FILE.test(target)) return 'protected_path_agent_identity';
    if (tool === 'Grep' && ctx.agentIdentityUnder?.(target)) return 'protected_path_agent_identity';
    if (mode === 'write') {
      const claudeDir = ctx.real(ctx.claudeConfigDir);
      const managed = realish(claudeSettingsFile('managed'));
      if (CLAUDE_SETTINGS_FILE.test(raw) || CLAUDE_SETTINGS_FILE.test(target)
        || norm(target) === norm(join(claudeDir, 'settings.json')) || norm(target) === norm(join(claudeDir, 'settings.local.json'))
        || inside(dirname(managed), target)) {
        return 'protected_path_claude_settings';
      }
      if (ATP_PROJECT_SETTINGS.test(raw) || ATP_PROJECT_SETTINGS.test(target)) return 'protected_path_atp_settings';
    }
  }
  return null;
}

// ---- decisions -------------------------------------------------------------

/**
 * Decide one PreToolUse or PreSkillShellCommand payload.
 * Returns { decision, reason, category, enforcement, output, exitCode, detail }.
 * `output` is the JSON to print (or null for "no opinion").
 */
export function decideClaude(payload, settings, ctx = pathContext()) {
  const block = (reason) => ({ decision: 'deny', reason, category: null, enforcement: 'blocked', output: null, exitCode: 2 });
  if (!payload || typeof payload !== 'object' || typeof payload.tool_name !== 'string'
    || (payload.hook_event_name !== 'PreToolUse' && payload.hook_event_name !== 'PreSkillShellCommand')) {
    return block('ATP: unrecognized hook event');
  }
  const tool = payload.tool_name;
  const skillShell = payload.hook_event_name === 'PreSkillShellCommand';
  // A skill's injected command is shell whatever the trusted map says about the tool name.
  let result = skillShell
    ? effectiveDecision(tool, { ...settings, tools: { ...settings.tools, [tool]: 'shell' }, project: settings.project && { ...settings.project, tools: { ...settings.project.tools, [tool]: 'shell' } } })
    : effectiveDecision(tool, settings, payload.tool_input ?? null);
  let { category } = result;
  // Protected paths are ATP's own rule, not a property of whichever settings
  // layer won. A project layer may remap a file tool to another category, and
  // when that ranks stricter than the trusted decision it wins; the check must
  // still run, or the remap turns a hard deny into an approval prompt. So it
  // runs whenever the built-in map, the trusted layer or the project layer
  // treats the tool as a filesystem tool, with the built-in access mode (a
  // remap carries none; a tool ATP does not know is treated as a write).
  let protectedPath = false;
  const builtin = CLAUDE_TOOLS[tool];
  const fileTool = builtin?.category === 'filesystem' || result.trusted.category === 'filesystem' || result.project?.category === 'filesystem';
  // Skipped only when the trusted layer already denies; a deny that came from the
  // project layer is still replaced, so the record names the rule that applies.
  if (!skillShell && result.trusted.decision !== 'deny' && fileTool) {
    const cwd = typeof payload.cwd === 'string' && isAbsolute(payload.cwd) ? payload.cwd : process.cwd();
    const reason = protectedPathReason(tool, builtin?.mode ?? 'write', payload.tool_input, cwd, ctx);
    if (reason) {
      // Reported under the trusted layer: the project did not cause this deny.
      result = { ...result.trusted, trusted: result.trusted, project: result.project, decision: 'deny', reason };
      ({ category } = result);
      protectedPath = true;
    }
  }
  const mode = payload.permission_mode;
  if (result.decision === 'require_approval' && mode !== undefined && !PROMPTING_MODES.has(mode)) {
    const label = String(mode).replace(/[^A-Za-z]/g, '').slice(0, 32) || 'unknown';
    result = { ...result, decision: 'deny', reason: `approval_unavailable_in_${label}_mode${result.reason?.startsWith('destination_') ? `; ${result.reason}` : ''}` };
  }
  const target = category === tool ? tool : `${tool} → ${category}`;
  const layer = !protectedPath && result.project && result.decision !== result.trusted.decision ? ` (tightened by ${settings.project.file})` : '';
  const reason = `ATP profile ${result.profile}${layer}: ${target}${skillShell ? ' (skill shell command)' : ''} is ${result.decision.replace('_', ' ')}${result.reason ? ` (${result.reason})` : ''}`;
  const detail = { trustedProfile: settings.profile, projectProfile: settings.project?.profile ?? null };
  if (result.decision === 'allow') return { decision: 'allow', reason, category, enforcement: 'deferred_to_runtime', output: null, exitCode: 0, detail };
  if (skillShell) {
    // Injected skill commands never prompt, so an approval cannot be asked for: block.
    return { decision: result.decision, reason, category, enforcement: 'blocked', output: null, exitCode: 2, detail };
  }
  const permissionDecision = result.decision === 'require_approval' ? 'ask' : 'deny';
  return {
    decision: result.decision,
    reason,
    category,
    enforcement: permissionDecision === 'ask' ? 'ask_user' : 'deny',
    exitCode: 0,
    detail,
    output: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: reason } },
  };
}

/** Claude Code managed (administrator) settings location for this OS. */
export function managedSettingsFile() {
  if (process.env.ATP_CLAUDE_MANAGED_SETTINGS) return process.env.ATP_CLAUDE_MANAGED_SETTINGS; // tests and packaging
  if (platform() === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform() === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

export function claudeSettingsFile(scope, cwd = process.cwd()) {
  if (scope === 'managed') return managedSettingsFile();
  if (scope === 'user') return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
  if (scope === 'project') return join(cwd, '.claude', 'settings.json');
  if (scope === 'local') return join(cwd, '.claude', 'settings.local.json');
  throw new Error('scope must be user, project, local or managed');
}

/** The directory Claude Code reads its own settings from (CLAUDE_CONFIG_DIR or ~/.claude). */
function claudeConfigDir() {
  return resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
}

/** POSIX single-quote: wrap in '...' and escape any embedded single quote. */
function shSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * The exact command Claude Code runs. A repository opened in a guarded session
 * can set environment variables through Claude Code's `.claude/settings.json`
 * `env` key, and hook processes inherit them. Left unchecked, ATP_HOME could
 * redirect the hook to a repository-controlled profile and audit log, and
 * NODE_OPTIONS (or LD_PRELOAD, BASH_ENV, ...) could preload repository code that
 * makes the hook exit "allow". So on POSIX the command starts from an empty
 * environment (`env -i`) with only a fixed PATH; the trusted ATP_HOME and
 * CLAUDE_CONFIG_DIR, resolved at install time, are passed as arguments, not
 * inherited. `os.homedir()` reads the OS passwd entry, not $HOME, so clearing
 * the environment does not let a repository spoof the home directory.
 *
 * Windows has no equivalent one-shot environment clear; there the trusted values
 * are still passed as arguments and override any inherited ATP_HOME /
 * CLAUDE_CONFIG_DIR in-process (see applyHookEnv). NODE_OPTIONS on Windows is a
 * documented residual gap.
 */
export function hookCommand() {
  const bin = resolve(fileURLToPath(new URL('../bin/atp.mjs', import.meta.url)));
  const node = process.execPath;
  const home = resolve(atpHome());
  const cfg = claudeConfigDir();
  if (platform() === 'win32') {
    return `${JSON.stringify(node)} ${JSON.stringify(bin)} ${HOOK_MARKER} ${HOOK_HOME_FLAG} ${JSON.stringify(home)} ${HOOK_CONFIG_FLAG} ${JSON.stringify(cfg)}`;
  }
  return `/usr/bin/env -i PATH=/usr/bin:/bin ${JSON.stringify(node)} ${JSON.stringify(bin)} ${HOOK_MARKER} ${HOOK_HOME_FLAG} ${shSingleQuote(home)} ${HOOK_CONFIG_FLAG} ${shSingleQuote(cfg)}`;
}

/**
 * The command installed in Claude Code's managed settings when the ATP service
 * is installed. It runs for every account on the machine, so it carries no
 * per-user paths: the environment is cleared, and the hook takes the account's
 * home from the OS account database. `node` and `bin` are the administrator-owned
 * copies the installer verified.
 */
export function serviceHookCommand(node, bin) {
  return `/usr/bin/env -i PATH=/usr/bin:/bin ${JSON.stringify(node)} ${JSON.stringify(bin)} ${HOOK_MARKER}`;
}

/** True for a command of exactly the serviceHookCommand shape. */
export function isServiceHookCommand(command) {
  const files = commandExecutables(command);
  return files.length === 2 && command === serviceHookCommand(files[0], files[1]);
}

export const HOOK_HOME_FLAG = '--atp-home';
export const HOOK_CONFIG_FLAG = '--claude-config-dir';

/**
 * Apply the trusted paths baked into an installed hook command to this process,
 * before any hook logic runs. On POSIX `env -i` has already cleared the
 * environment; these arguments restore the trusted ATP_HOME and
 * CLAUDE_CONFIG_DIR. On Windows the environment is not cleared, so this also
 * overrides any ATP_HOME / CLAUDE_CONFIG_DIR a repository injected, and drops
 * NODE_OPTIONS as hygiene (it has already acted on Windows, but not on POSIX).
 */
export function applyHookEnv(argv, env = process.env) {
  const flagValue = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const home = flagValue(HOOK_HOME_FLAG);
  const cfg = flagValue(HOOK_CONFIG_FLAG);
  if (typeof home === 'string') env.ATP_HOME = home;
  if (typeof cfg === 'string') env.CLAUDE_CONFIG_DIR = cfg;
  delete env.NODE_OPTIONS;
}

function readSettings(file) {
  if (!existsSync(file)) return {};
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} is not a JSON object`);
  return value;
}

function isAtpEntry(entry) {
  return Array.isArray(entry?.hooks) && entry.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(HOOK_MARKER));
}

/** Absolute paths embedded in an installed command: "<node>" "<atp.mjs>" guard hook claude-code. */
export function commandExecutables(command) {
  return [...String(command).matchAll(/"((?:[^"\\]|\\.)*)"/g)].slice(0, 2).map((m) => JSON.parse(`"${m[1]}"`));
}

export function claudeStatus(scope, cwd) {
  const file = claudeSettingsFile(scope, cwd);
  const settings = readSettings(file);
  const events = {};
  for (const event of Object.keys(CLAUDE_EVENTS)) {
    const entries = (Array.isArray(settings.hooks?.[event]) ? settings.hooks[event] : []).filter(isAtpEntry);
    events[event] = entries.map((e) => ({
      matcher: e.matcher ?? '',
      matchesAll: MATCH_ALL.has(e.matcher ?? ''),
      hooks: e.hooks.filter((h) => typeof h?.command === 'string' && h.command.includes(HOOK_MARKER))
        .map((h) => ({ command: h.command, onFailure: h.onFailure ?? null, timeout: h.timeout ?? null })),
    }));
  }
  const pre = events.PreToolUse;
  return {
    scope,
    file,
    installed: pre.length > 0,
    commands: pre.flatMap((e) => e.hooks.map((h) => h.command)),
    events,
    disableAllHooks: settings.disableAllHooks === true,
  };
}

export function installClaude(scope, cwd, command = hookCommand()) {
  const file = claudeSettingsFile(scope, cwd);
  const settings = readSettings(file);
  if (existsSync(file)) copyFileSync(file, `${file}.atp-backup`);
  settings.hooks ??= {};
  for (const [event, role] of Object.entries(CLAUDE_EVENTS)) {
    const kept = (Array.isArray(settings.hooks[event]) ? settings.hooks[event] : []).filter((entry) => !isAtpEntry(entry));
    const hook = { type: 'command', command, timeout: 10, ...(role === 'block' ? { onFailure: 'block' } : {}) };
    settings.hooks[event] = [...kept, { matcher: CLAUDE_MATCHER, hooks: [hook] }];
  }
  writeJson(file, settings);
  return { file, command, matcher: CLAUDE_MATCHER, events: Object.keys(CLAUDE_EVENTS) };
}

export function uninstallClaude(scope, cwd) {
  const file = claudeSettingsFile(scope, cwd);
  if (!existsSync(file)) return { file, removed: 0 };
  const settings = readSettings(file);
  let removed = 0;
  for (const event of Object.keys(CLAUDE_EVENTS)) {
    const before = Array.isArray(settings.hooks?.[event]) ? settings.hooks[event] : [];
    const kept = before.filter((entry) => !isAtpEntry(entry));
    if (kept.length === before.length) continue;
    removed += before.length - kept.length;
    if (kept.length === 0) delete settings.hooks[event];
    else settings.hooks[event] = kept;
  }
  if (removed === 0) return { file, removed: 0 };
  copyFileSync(file, `${file}.atp-backup`);
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  writeJson(file, settings);
  return { file, removed };
}
