import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BUILTIN_PROFILES, evaluateActionWithProfile } from 'atp-profiles';

/**
 * Default mapping from Hermes tool names to ATP action categories. Filesystem
 * tools name the argument that carries their target path so the hook can scope it.
 */
export const DEFAULT_TOOLS = Object.freeze({
  read_file: Object.freeze({ category: 'filesystem', mode: 'read', pathArg: 'path' }),
  write_file: Object.freeze({ category: 'filesystem', mode: 'write', pathArg: 'path' }),
  patch: Object.freeze({ category: 'filesystem', mode: 'write', pathArg: 'path', patchArg: 'patch' }),
  terminal: Object.freeze({ category: 'shell' }),
});

const STATES = new Set(['planning', 'executing', 'communicating', 'completed']);
const CONFIG_KEYS = new Set(['$schema', 'profile', 'state', 'tools', 'paths', 'onApproval']);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Categories that move data off the machine. A tool in one of them must say
 * where it may send: without that the profile's category check alone would let
 * a call go to any address.
 */
const OUTBOUND = new Set(['network', 'messaging', 'external-messaging']);
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAILBOX = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@([A-Za-z0-9.-]+)$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const block = (message) => ({ action: 'block', message: `ATP: ${message}` });

/** One allowed network destination: "host", "host:port" or "*.host" (subdomains only). */
function isHostRule(rule) {
  const match = /^(\*\.)?([^:]+)(?::(\d{1,5}))?$/.exec(rule);
  if (!match || !HOST.test(match[2])) return false;
  // "*.com" would allow almost everything.
  if (match[1] && !match[2].includes('.')) return false;
  return match[3] === undefined || (Number(match[3]) > 0 && Number(match[3]) < 65536 && match[3] !== '443');
}

/** One allowed recipient: "name@host", "@host" (anyone at that host) or an exact ID such as "#ops". */
function isRecipientRule(rule) {
  if (!rule.includes('@')) return /^[^\s,;<>*]+$/.test(rule);
  return rule.startsWith('@') ? HOST.test(rule.slice(1)) : MAILBOX.test(rule) && HOST.test(rule.split('@')[1]);
}

function normalizeOutbound(name, spec) {
  if (spec.fixedDestination !== undefined) {
    if (spec.destinationArgs !== undefined || spec.destinations !== undefined) {
      throw new ConfigError(`tools.${name}: use either fixedDestination or destinationArgs with destinations`);
    }
    if (typeof spec.fixedDestination !== 'string' || !/^[^\s,;<>*]+$/.test(spec.fixedDestination)) {
      throw new ConfigError(`tools.${name}.fixedDestination must name the one place this tool can send to`);
    }
    return Object.freeze({ category: spec.category, fixedDestination: spec.fixedDestination });
  }
  const isList = (value) => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item !== '');
  if (!isList(spec.destinationArgs) || !isList(spec.destinations)) {
    throw new ConfigError(`tools.${name} is a ${spec.category} tool, so it must say where it may send: set destinationArgs and destinations, or fixedDestination`);
  }
  const destinations = spec.destinations.map((rule) => (spec.category === 'network' ? rule.toLowerCase() : rule));
  const valid = spec.category === 'network' ? isHostRule : isRecipientRule;
  for (const rule of destinations) {
    if (!valid(rule)) throw new ConfigError(`tools.${name}.destinations: ${rule} is not a valid ${spec.category} destination`);
  }
  return Object.freeze({
    category: spec.category,
    destinationArgs: Object.freeze([...spec.destinationArgs]),
    destinations: Object.freeze(destinations),
  });
}

function normalizeTool(name, spec) {
  if (!isObject(spec)) throw new ConfigError(`tools.${name} must be an object or null`);
  for (const key of Object.keys(spec)) {
    if (!['category', 'mode', 'pathArg', 'patchArg', 'destinationArgs', 'destinations', 'fixedDestination'].includes(key)) throw new ConfigError(`tools.${name}: unknown key ${key}`);
  }
  if (typeof spec.category !== 'string' || spec.category === '') {
    throw new ConfigError(`tools.${name}.category must be a non-empty string`);
  }
  if (!OUTBOUND.has(spec.category) && ['destinationArgs', 'destinations', 'fixedDestination'].some((key) => spec[key] !== undefined)) {
    throw new ConfigError(`tools.${name}: destination settings apply only to network and messaging tools`);
  }
  if (spec.category === 'filesystem') {
    if (spec.mode !== 'read' && spec.mode !== 'write') {
      throw new ConfigError(`tools.${name}.mode must be "read" or "write" for filesystem tools`);
    }
    if (typeof spec.pathArg !== 'string' || spec.pathArg === '') {
      throw new ConfigError(`tools.${name}.pathArg must name the argument that holds the path`);
    }
    if (spec.patchArg !== undefined && (spec.mode !== 'write' || typeof spec.patchArg !== 'string' || spec.patchArg === '')) {
      throw new ConfigError(`tools.${name}.patchArg must name the V4A patch argument of a write tool`);
    }
    return Object.freeze({ category: 'filesystem', mode: spec.mode, pathArg: spec.pathArg, ...(spec.patchArg ? { patchArg: spec.patchArg } : {}) });
  }
  if (spec.mode !== undefined || spec.pathArg !== undefined || spec.patchArg !== undefined) {
    throw new ConfigError(`tools.${name}: mode, pathArg and patchArg apply only to filesystem tools`);
  }
  if (OUTBOUND.has(spec.category)) return normalizeOutbound(name, spec);
  return Object.freeze({ category: spec.category });
}

function normalizeRoots(list, label, baseDir) {
  if (list === undefined) return Object.freeze([]);
  if (!Array.isArray(list)) throw new ConfigError(`paths.${label} must be an array of directories`);
  return Object.freeze(list.map((entry) => {
    if (typeof entry !== 'string' || entry === '') throw new ConfigError(`paths.${label} entries must be non-empty strings`);
    try {
      return realpathSync(resolve(baseDir, entry));
    } catch {
      throw new ConfigError(`paths.${label}: ${entry} does not exist`);
    }
  }));
}

/**
 * Validate a raw configuration object. Relative paths resolve against baseDir
 * (the configuration file's directory when loaded with loadConfig).
 */
export function normalizeConfig(raw, baseDir = process.cwd()) {
  if (!isObject(raw)) throw new ConfigError('configuration must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) throw new ConfigError(`unknown configuration key: ${key}`);
  }
  const profileName = raw.profile ?? 'safe-default';
  if (typeof profileName !== 'string' || !Object.hasOwn(BUILTIN_PROFILES, profileName)) {
    throw new ConfigError(`unknown profile: ${String(profileName)} (built-in: ${Object.keys(BUILTIN_PROFILES).join(', ')})`);
  }
  const state = raw.state ?? 'executing';
  if (!STATES.has(state)) throw new ConfigError(`state must be one of ${[...STATES].join(', ')}`);
  const onApproval = raw.onApproval ?? 'block';
  if (onApproval !== 'block' && onApproval !== 'escalate') {
    throw new ConfigError('onApproval must be "block" or "escalate"');
  }

  const tools = { ...DEFAULT_TOOLS };
  if (raw.tools !== undefined) {
    if (!isObject(raw.tools)) throw new ConfigError('tools must be an object');
    for (const [name, spec] of Object.entries(raw.tools)) {
      if (spec === null) delete tools[name];
      else tools[name] = normalizeTool(name, spec);
    }
  }

  if (raw.paths !== undefined && !isObject(raw.paths)) throw new ConfigError('paths must be an object');
  const paths = raw.paths ?? {};
  for (const key of Object.keys(paths)) {
    if (key !== 'read' && key !== 'write') throw new ConfigError(`paths: unknown key ${key}`);
  }

  return Object.freeze({
    profileName,
    profile: BUILTIN_PROFILES[profileName],
    state,
    onApproval,
    tools: Object.freeze(tools),
    roots: Object.freeze({
      read: normalizeRoots(paths.read, 'read', baseDir),
      write: normalizeRoots(paths.write, 'write', baseDir),
    }),
  });
}

/** Read and validate a JSON configuration file. Throws ConfigError on any problem. */
export function loadConfig(file) {
  if (typeof file !== 'string' || file === '') throw new ConfigError('no configuration file given');
  const path = resolve(file);
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new ConfigError(`cannot read ${path}: ${error.message}`);
  }
  return normalizeConfig(raw, dirname(path));
}

function within(root, target) {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolve the real target of a path, following symlinks; new files resolve via their parent. */
function resolveTarget(requested, mode) {
  try {
    return realpathSync(requested);
  } catch (error) {
    if (mode !== 'write' || error.code !== 'ENOENT') return null;
  }
  // A write may create a new file, but never through a dangling symlink.
  try {
    lstatSync(requested);
    return null;
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
  }
  try {
    return join(realpathSync(dirname(requested)), basename(requested));
  } catch {
    return null;
  }
}

// V4A headers, matched exactly as Hermes matches them (tools/file_tools.py
// _V4A_SINGLE_HEADER_RE / _V4A_MOVE_HEADER_RE and tools/patch_parser.py
// _OP_MARKERS): anchored at the start of a line, not at its end.
const V4A_SINGLE = /^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*(.+)/;
const V4A_MOVE = /^\*\*\*\s*Move\s+File:\s*(.+?)\s*->\s*(.+)/;
const V4A_ANY_HEADER = /^\*\*\*\s*(?:Update|Add|Delete|Move)\s+File:/;
// Characters on which Python's str.strip()/re \s and JavaScript's trim()/\s
// disagree, plus line separators JavaScript's `.` will not cross. A body that
// contains any of them could name a target this hook reads differently from
// Hermes, so it is refused rather than interpreted.
const AMBIGUOUS = /[\u0000-\u0008\u000b-\u001f\u007f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

/**
 * Every file a V4A patch body can touch: Add, Update and Delete targets and
 * both ends of a Move. Headers are collected from every line, inside or
 * outside Begin/End markers, which is a superset of what Hermes applies.
 * Returns { ok: true, targets } or { ok: false, reason }.
 */
export function v4aTargets(patch) {
  if (typeof patch !== 'string') return { ok: false, reason: 'patch body is not a string' };
  const text = patch.replace(/\r\n/g, '\n');
  if (text.includes('\r') || AMBIGUOUS.test(text)) return { ok: false, reason: 'patch body contains control or ambiguous whitespace characters' };
  const targets = [];
  for (const line of text.split('\n')) {
    const move = V4A_MOVE.exec(line);
    if (move) {
      targets.push(move[1].trim(), move[2].trim());
      continue;
    }
    const single = V4A_SINGLE.exec(line);
    if (single) {
      targets.push(single[1].trim());
      continue;
    }
    if (V4A_ANY_HEADER.test(line)) return { ok: false, reason: 'patch body has a file header without a usable target' };
  }
  if (targets.some((t) => t === '')) return { ok: false, reason: 'patch body names an empty target' };
  return { ok: true, targets };
}

/** Scope one requested path; returns a problem string or null. */
function checkTarget(config, name, mode, value, cwd) {
  if (typeof value !== 'string' || value === '') return `${name} has an empty path`;
  // Hermes expands a leading ~ with the backend's HOME, which this hook cannot see.
  if (value.startsWith('~')) return `${name} path starts with ~, which this hook does not resolve`;
  if (!isAbsolute(value) && (typeof cwd !== 'string' || !isAbsolute(cwd))) {
    return `${name} has a relative path but no absolute working directory`;
  }
  const target = resolveTarget(resolve(isAbsolute(value) ? '/' : cwd, value), mode);
  if (target === null) return `${name} path cannot be resolved`;
  const roots = mode === 'read' ? [...config.roots.read, ...config.roots.write] : config.roots.write;
  if (!roots.some((root) => within(root, target))) return `${name} path is outside the configured ${mode} scope`;
  return null;
}

function checkPath(config, name, spec, payload) {
  const input = isObject(payload.tool_input) ? payload.tool_input : {};
  const requested = [];
  const pathValue = input[spec.pathArg];
  if (pathValue !== undefined && pathValue !== null && pathValue !== '') requested.push(pathValue);
  if (spec.patchArg) {
    const body = input[spec.patchArg];
    if (body !== undefined && body !== null && body !== '') {
      if (typeof body !== 'string') return `${name} ${spec.patchArg} argument is not a string`;
      if (body.trim() !== '' || requested.length === 0) {
        const parsed = v4aTargets(body);
        if (!parsed.ok) return `${name}: ${parsed.reason}`;
        if (parsed.targets.length === 0 && requested.length === 0) return `${name} patch names no file`;
        requested.push(...parsed.targets);
      }
    }
  }
  if (requested.length === 0) return `${name} has no ${spec.pathArg} argument`;
  for (const value of requested) {
    const problem = checkTarget(config, name, spec.mode, value, payload.cwd);
    if (problem) return problem;
  }
  return null;
}

/**
 * The host (and any port) an https URL names, or null. The tool that makes the
 * request parses the URL again, perhaps in Python, so anything two parsers
 * could read differently (credentials, backslashes, control characters,
 * unusual host spellings) is refused rather than interpreted.
 */
function urlHost(value) {
  const match = /^https:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?(?:[/?#][\x21-\x5b\x5d-\x7e]*)?$/i.exec(value);
  if (!match) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = match[1].toLowerCase();
  if (!HOST.test(host) || url.hostname !== host || url.username || url.password) return null;
  return url.port ? `${host}:${url.port}` : host;
}

function networkAllowed(rules, host) {
  return rules.some((rule) => (rule.startsWith('*.') ? host.endsWith(rule.slice(1)) : rule === host));
}

/** The recipient in comparable form (a mailbox host is case-insensitive), or null if it could name more than one. */
function recipient(value) {
  if (!value.includes('@')) return /^[^\s,;<>*]+$/.test(value) ? value : null;
  const match = MAILBOX.exec(value);
  if (!match || !HOST.test(match[1].toLowerCase())) return null;
  return `${value.slice(0, value.length - match[1].length)}${match[1].toLowerCase()}`;
}

function recipientAllowed(rules, to) {
  return rules.some((rule) => (rule.startsWith('@') ? to.includes('@') && to.slice(to.indexOf('@')) === rule : rule === to));
}

/** Where this call would send. Returns { problem } or { destinations }, sorted and without repeats. */
function checkDestinations(name, spec, payload) {
  if (spec.fixedDestination) return { destinations: [spec.fixedDestination] };
  const input = isObject(payload.tool_input) ? payload.tool_input : {};
  const found = new Set();
  for (const arg of spec.destinationArgs) {
    if (!Object.hasOwn(input, arg) || input[arg] === null || input[arg] === '') continue;
    for (const value of Array.isArray(input[arg]) ? input[arg] : [input[arg]]) {
      if (typeof value !== 'string') return { problem: `${name} ${arg} is not text` };
      const network = spec.category === 'network';
      const target = network ? urlHost(value) : recipient(value);
      if (target === null) return { problem: `${name} ${arg} is not a plain ${network ? 'https address' : 'single recipient'}` };
      if (!(network ? networkAllowed : recipientAllowed)(spec.destinations, target)) {
        return { problem: `${name} destination ${target} is not in the allowed list` };
      }
      found.add(target);
    }
  }
  if (found.size === 0) return { problem: `${name} names no destination` };
  return { destinations: [...found].sort() };
}

/**
 * Decide one Hermes pre_tool_call event. Returns the Hermes stdout directive:
 * {} to proceed, {action:"block", message} to block, or, when onApproval is
 * "escalate", {action:"approve", message, rule_key} for Hermes' approval gate.
 */
export function decide(config, payload) {
  if (!isObject(payload) || payload.hook_event_name !== 'pre_tool_call') return block('unrecognized hook event');
  const name = payload.tool_name;
  if (typeof name !== 'string' || !Object.hasOwn(config.tools, name)) {
    return block(`tool ${typeof name === 'string' ? name : '(missing)'} is not mapped to an ATP action`);
  }
  const spec = config.tools[name];
  const result = evaluateActionWithProfile(config.profile, { actionType: spec.category, state: config.state });
  if (result.decision !== 'allow' && result.decision !== 'require_approval') {
    return block(`${name} is denied by profile ${config.profileName} (${result.reason ?? 'denied'})`);
  }
  if (spec.category === 'filesystem') {
    const modes = config.profile.controls?.filesystem?.modes ?? [];
    if (!modes.includes(spec.mode)) {
      return block(`${name} needs filesystem ${spec.mode} access, which profile ${config.profileName} does not permit`);
    }
    const problem = checkPath(config, name, spec, payload);
    if (problem) return block(problem);
  }
  let scope = '';
  if (OUTBOUND.has(spec.category)) {
    const checked = checkDestinations(name, spec, payload);
    if (checked.problem) return block(checked.problem);
    // An "always" answer in Hermes is remembered by rule_key, so the key names the destination.
    scope = `:${checked.destinations.join(',')}`;
  }
  if (result.decision === 'require_approval') {
    if (config.onApproval === 'escalate') {
      return {
        action: 'approve',
        message: `ATP: ${name}${scope && ` to ${scope.slice(1)}`} requires approval under profile ${config.profileName} (${result.reason ?? 'approval required'})`,
        rule_key: `atp:${config.profileName}:${name}${scope}`,
      };
    }
    return block(`${name} requires approval under profile ${config.profileName}; approval escalation is disabled`);
  }
  if (result.allowed !== true) return block(`${name} was not allowed`);
  return {};
}

/** Convenience: bind a validated configuration to a decision function. */
export function createHook(config) {
  return (payload) => decide(config, payload);
}
