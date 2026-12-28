// Command registry shared by subcommands (`atp profile check Bash`), one-shot
// mode (`atp -p "/profile check Bash"`) and the interactive shell. Every command
// returns { ok, text, data } so `--json` can print `data` unchanged.
import { doctor } from './doctor.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { BUILTIN_PROFILES, evaluateActionWithProfile } from 'atp-profiles';
import { addMlDsa87Key, createIdentity, describeIdentity } from './identity.mjs';
import { readEntries, readHead, verifyAudit } from './audit.mjs';
import { connectStudio, disconnectStudio, readLink, stopState } from './studio-link.mjs';
import { packCrumbs, readCrumbFile, sendCrumbs, verifyCrumbs } from './crumbs.mjs';
import { loadSettings, setUserProfile } from './settings.mjs';
import { claudeStatus, effectiveDecision, installClaude, uninstallClaude } from './guard-claude.mjs';
import { hermesStatus, installHermes } from './guard-hermes.mjs';
import { c, decisionBadge, kv } from './ui.mjs';
import { atpHome, paths } from './home.mjs';
import { readServiceDeclaration, serviceLayout } from './service/layout.mjs';
import { plainText } from './plain-text.mjs';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const COMMANDS = [
  ['help', 'Show commands'],
  ['watch [--no-open]', 'Follow guard decisions live in your browser (this account\'s audit trail, or ATP Shield\'s)'],
  ['watch --demo [--no-open]', 'Replay a simulated agent policy decision in your browser'],
  ['watch --chat', 'EXPERIMENTAL: started by a chat app such as Claude Desktop to show Agent Watch as a read-only card'],
  ['doctor', 'Check local versions and settings; show guard verification gaps'],
  ['status', 'Profile, identity, guards and audit at a glance'],
  ['init [name]', 'Create a starter agent project (runs create-atp-agent)'],
  ['identity create [--name n] [--domain d] [--force]', 'Create a local did:atp identity (hybrid Ed25519 + ML-DSA-65)'],
  ['identity show', 'Show the local identity (public keys only)'],
  ['identity add-key ml-dsa-87', 'Optional: add an ML-DSA-87 key, so audit records carry a third signature'],
  ['profile list', 'List built-in ATP profiles'],
  ['profile show <id>', 'Show a profile\'s controls and state policies'],
  ['profile check <tool|category> [--state s] [--profile p]', 'What the active profile decides for an action'],
  ['guard install claude-code [--scope user|project|local|managed]', 'Run ATP before every Claude Code tool call (PreToolUse, PreSkillShellCommand; outcomes via PostToolUse)'],
  ['guard install hermes [--read dir] [--write dir] [--escalate]', 'Configure ATP for Hermes Agent and print the hook to add'],
  ['guard hook agent --identity <file>', 'For your own agent: decide one action read as JSON on stdin; exit 0 to go ahead, 2 to stop'],
  ['guard uninstall claude-code [--scope ...]', 'Remove the ATP hook from Claude Code settings'],
  ['guard status', 'Show where ATP guards are installed'],
  ['service install --experimental --profile <id> --user <name> [--user ...] [--dry-run]', 'EXPERIMENTAL, Linux, as administrator: run ATP decisions, signing and audit under a separate account. Not independently reviewed.'],
  ['service uninstall', 'Linux, as administrator: remove the experimental ATP service (keeps its audit trail)'],
  ['service status', 'Show whether the experimental ATP service is installed and who is enrolled'],
  ['audit [--limit n]', 'Show recent guard decisions'],
  ['audit verify [--require-pq] [--expect-did <did>]', 'Verify the audit chain and its Ed25519 and ML-DSA-65 signatures'],
  ['audit head', 'Print the signed end receipt: how many records the trail has and the hash of the last. Keep a copy somewhere else'],
  ['audit verify --witness <file>', 'Also check the trail against a receipt you kept elsewhere, to catch records removed from the end'],
  ['audit crumbs [--from n] [--limit n]', 'EXPERIMENTAL: print signed records so another system can check them'],
  ['audit crumbs verify <file> [--expect-did <did>]', 'EXPERIMENTAL: check a file made by audit crumbs, on any machine'],
  ['audit crumbs send [--to <https address>]', 'EXPERIMENTAL: send new records to your ATP Studio (token in ATP_STUDIO_TOKEN)'],
  ['studio connect --to <https address>', 'EXPERIMENTAL: let your ATP Studio stop this identity (token in ATP_STUDIO_TOKEN)'],
  ['studio status', 'EXPERIMENTAL: is this identity connected, and may it continue?'],
  ['studio disconnect', 'EXPERIMENTAL: remove the connection; the guard decides alone again'],
  ['audit verify [--require-ml-dsa-87] [--expect-ml-dsa-87 <fingerprint>]', 'Also require an ML-DSA-87 signature on every record, optionally from one pinned key'],
  ['version', 'Show the CLI version'],
];

const ok = (text, data) => ({ ok: true, text, data });
const fail = (text, data = { error: text }) => ({ ok: false, text: c.red(text), data });

export function parseArgs(tokens) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('--')) { positional.push(token); continue; }
    const [name, inline] = token.slice(2).split(/=(.*)/s, 2);
    const takesValue = ['name', 'domain', 'state', 'profile', 'scope', 'read', 'write', 'limit', 'user', 'expect-did', 'expect-ml-dsa-87', 'witness', 'from', 'to'].includes(name);
    const value = takesValue ? (inline ?? tokens[(i += 1)]) : true;
    if (takesValue && (value === undefined || value === '')) throw new Error(`--${name} needs a value`);
    if (name === 'read' || name === 'write' || name === 'user') (flags[name] ??= []).push(value);
    else flags[name] = value;
  }
  return { positional, flags };
}

function helpText() {
  const width = Math.max(...COMMANDS.map(([u]) => u.length));
  return [
    `${c.bold('atp')} ${c.dim(`v${VERSION}`)} · Agent Trust Protocol in your terminal`,
    '',
    ...COMMANDS.map(([usage, description]) => `  ${c.cyan(usage.padEnd(width))}  ${description}`),
    '',
    c.dim('In the interactive shell, prefix commands with /, e.g. /profile check Bash. Add --json for machine output.'),
  ].join('\n');
}

function statusData(cwd) {
  const settings = loadSettings(cwd);
  const identity = describeIdentity();
  const claude = ['user', 'project', 'local'].map((scope) => {
    try { return claudeStatus(scope, cwd); } catch (error) { return { scope, installed: false, error: error.message }; }
  });
  const hermes = hermesStatus();
  const entries = readEntries();
  const last = entries[entries.length - 1];
  return { settings, identity, guards: { claudeCode: claude, hermes: { configured: hermes.configured, file: hermes.file } }, audit: { entries: entries.length, last: last ?? null } };
}

function status(cwd) {
  const data = statusData(cwd);
  const guards = [
    ...data.guards.claudeCode.filter((g) => g.installed).map((g) => `claude-code (${g.scope})`),
    ...(data.guards.hermes.configured ? ['hermes'] : []),
  ];
  const text = kv([
    ['profile', `${c.bold(data.settings.profile)} · state ${data.settings.state}`],
    ['settings', data.settings.sources.length ? data.settings.sources.join(', ') : c.dim('defaults (no settings files)')],
    ['identity', data.identity ? data.identity.did : c.dim('none · run identity create')],
    ['guards', guards.length ? guards.join(', ') : c.dim('none · run guard install claude-code')],
    ['audit', data.audit.entries ? `${data.audit.entries} decisions · last ${data.audit.last.decision} ${data.audit.last.tool ?? data.audit.last.name ?? data.audit.last.actionType ?? ''} at ${data.audit.last.ts}` : c.dim('no decisions yet')],
  ]);
  return ok(text, data);
}

function profileCheck(target, flags, cwd) {
  if (!target) return fail('usage: profile check <tool|category> [--state s] [--profile p]');
  const settings = loadSettings(cwd);
  const profileId = flags.profile ?? settings.profile;
  if (!Object.hasOwn(BUILTIN_PROFILES, profileId)) return fail(`unknown profile ${profileId}`);
  const state = flags.state ?? settings.state;
  if (!['planning', 'executing', 'communicating', 'completed'].includes(state)) return fail(`unknown state ${state}`);
  // The same decision function the hook uses (without per-call path checks).
  const result = effectiveDecision(target, { ...settings, profile: profileId, state });
  const strip = (r) => r && { decision: r.decision, reason: r.reason ?? null, category: r.category, profile: r.profile };
  const data = {
    target, category: result.category, profile: result.profile, state, allowed: result.decision === 'allow',
    decision: result.decision, reason: result.reason, trusted: strip(result.trusted), project: strip(result.project),
  };
  const tightened = result.project && result.decision !== result.trusted.decision ? c.dim(` · tightened by ${settings.project.file}`) : '';
  const text = `${decisionBadge(result.decision)}  ${c.bold(target)}${result.category !== target ? c.dim(` → ${result.category}`) : ''} under ${result.profile} (${state})${result.reason ? c.dim(` · ${result.reason}`) : ''}${tightened}`;
  return ok(text, data);
}

async function guard(positional, flags, cwd) {
  const [action, target] = positional;
  if (action === 'status') {
    const claude = ['user', 'project', 'local', 'managed'].map((scope) => {
      try { return claudeStatus(scope, cwd); } catch (error) { return { scope, installed: false, file: null, error: error.message }; }
    });
    const hermes = hermesStatus();
    const text = [
      ...claude.map((g) => `${g.installed ? c.green('●') : c.dim('○')} claude-code ${g.scope.padEnd(7)} ${c.dim(g.file ?? g.error)}`),
      `${hermes.configured ? c.green('●') : c.dim('○')} hermes             ${c.dim(hermes.file)}`,
    ].join('\n');
    return ok(text, { claudeCode: claude, hermes });
  }
  if (action === 'install' && target === 'claude-code') {
    const scope = flags.scope ?? 'user';
    if (flags.profile !== undefined) setUserProfile(flags.profile);
    const result = installClaude(scope, cwd);
    const settings = loadSettings(cwd);
    const preview = ['Bash', 'Read', 'Write', 'Edit', 'WebFetch', 'TodoWrite', 'mcp__server__tool']
      .map((tool) => profileCheck(tool, {}, cwd).data)
      .map((d) => `    ${decisionBadge(d.decision).padEnd(16)} ${d.target}`);
    return ok([
      `${c.green('✓')} ATP now runs before every Claude Code tool call and skill shell command (${scope} settings)`,
      kv([['settings', result.file], ['matches', `${result.matcher} (${result.events.join(', ')})`], ['on failure', 'block (Claude Code 2.1.295 or later; run atp doctor)'], ['profile', `${settings.profile} · change with: atp guard install claude-code --profile <id>`]]),
      `  With ${settings.profile}, Claude Code will see:`,
      ...preview,
      c.dim('  For everyday coding, dev-mode asks only about unrecognised tools such as MCP; safe-default blocks file writes.'),
      c.dim('  Planning, task-list and subagent tools are classified as session tools and left to Claude Code\'s own permissions.'),
      c.dim('ATP only tightens Claude Code: allow defers to its normal permissions, require_approval asks you, deny blocks.'),
      c.dim('Restart Claude Code (or open /hooks) to load the change. A backup was kept as settings.json.atp-backup.'),
    ].join('\n'), result);
  }
  if (action === 'uninstall' && target === 'claude-code') {
    const result = uninstallClaude(flags.scope ?? 'user', cwd);
    return ok(result.removed ? `${c.green('✓')} removed ATP from ${result.file}` : `ATP was not installed in ${result.file}`, result);
  }
  if (action === 'install' && target === 'hermes') {
    const settings = loadSettings(cwd);
    const result = installHermes({ profile: settings.profile, read: flags.read ?? [], write: flags.write ?? [], onApproval: flags.escalate ? 'escalate' : 'block' });
    return ok([
      `${c.green('✓')} wrote ${result.file}`,
      'Add this to your Hermes profile config.yaml, then approve the hook when Hermes asks:',
      '',
      result.snippet,
    ].join('\n'), result);
  }
  return fail('usage: guard install claude-code|hermes · guard uninstall claude-code · guard status');
}

async function service(positional, flags) {
  const { applyInstall, applyUninstall, InstallError, planInstall, serviceStatus } = await import('./service/install.mjs');
  const [action] = positional;
  try {
    if (action === 'status') {
      const status = serviceStatus();
      if (!status.supported) return ok(c.dim('The ATP service is available on Linux only for now.'), status);
      const text = [
        `${status.declared ? c.green('●') : c.dim('○')} service ${status.declared ? 'declared' : 'not installed'} ${c.dim(status.declaration)}`,
        ...(status.auditKey ? [`  audit key pinned by the administrator: ${status.auditKey.alg} ${status.auditKey.fingerprint} ${c.dim('(check a trail against it: atp audit verify --expect-ml-dsa-87 <fingerprint>)')}`] : []),
        ...(status.declarationProblem ? [c.red(`  ${status.declarationProblem}`)] : []),
        ...status.enrolled.map((u) => `  ${u.listening ? c.green('●') : c.red('○')} ${u.name ?? u.uid} ${c.dim(u.socket)}${u.listening ? '' : c.red('  not listening: tool calls for this account are blocked')}`),
      ].join('\n');
      return ok(text, status);
    }
    if (action === 'install') {
      // Service mode has not had an independent security review. It must be asked for by name.
      if (!flags.experimental) {
        return fail([
          'ATP service mode is experimental and has not been independently reviewed.',
          'Do not rely on it to protect production systems yet. What it does and does not cover is in the README ("ATP service mode").',
          'To install it anyway, add --experimental.',
        ].join('\n'), { experimental: true });
      }
      let existingProfile;
      try { existingProfile = (await import('./home.mjs')).readJson('/var/lib/atp/settings.json')?.profile; } catch { /* unreadable: require --profile */ }
      const plan = planInstall({ users: flags.user ?? [], profile: flags.profile, existingProfile });
      if (plan.problems.length) return fail(['Cannot install the ATP service:', ...plan.problems.map((p) => `  - ${p}`)].join('\n'), { problems: plan.problems });
      if (flags['dry-run']) {
        return ok([
          'Would install the ATP service:',
          kv([['policy', plan.profile ?? existingProfile], ['guarded accounts', plan.accounts.map((a) => a.name).join(', ')], ['service account', 'atpd'], ['CLI copy', plan.layout.cliDir], ['service home', plan.layout.home], ['sockets', `${plan.layout.runDir}/u<uid>/atpd.sock`], ['unit', plan.layout.unit], ['Claude Code hook', plan.hookCommand]]),
        ].join('\n'), { plan: { ...plan, problems: undefined } });
      }
      const result = applyInstall(plan);
      return ok([
        `${c.green('✓')} ATP service installed ${c.yellow('(experimental: not independently reviewed)')}`,
        ...result.done.map((line) => `  ${line}`),
        result.started ? c.dim('Restart Claude Code for the managed hooks to load.') : c.yellow('The service is not running. Until it is, every guarded tool call for enrolled accounts is blocked.'),
      ].join('\n'), result);
    }
    if (action === 'uninstall') {
      const result = applyUninstall();
      return ok([`${c.green('✓')} ATP service removed`, ...result.done.map((line) => `  ${line}`)].join('\n'), result);
    }
  } catch (error) {
    if (error instanceof InstallError) return fail(error.message);
    throw error;
  }
  return fail('usage: service install --experimental --profile <id> --user <name> [--dry-run] · service uninstall · service status');
}

async function crumbs([action, file, ...extra], flags) {
  const only = (...names) => { for (const name of Object.keys(flags)) if (name !== 'json' && !names.includes(name)) throw new Error(`audit crumbs: unknown flag --${name}`); };
  if (action === undefined) {
    only('from', 'limit');
    const trail = await packCrumbs({ from: Number(flags.from ?? 1), ...(flags.limit === undefined ? {} : { limit: Number(flags.limit) }) });
    if (trail === null) return fail('there are no records from that position on yet');
    return ok(JSON.stringify(trail), trail);
  }
  if (action === 'verify' && file && !extra.length) {
    only('expect-did');
    if (flags['expect-did'] !== undefined && typeof flags['expect-did'] !== 'string') throw new Error('audit crumbs verify: --expect-did needs a DID');
    const result = await verifyCrumbs(readCrumbFile(file), { expectDid: flags['expect-did'] ?? null });
    const text = result.ok
      ? `${c.green('✓')} records ${result.from} to ${result.to} · unchanged · signed by ${plainText(result.did)}${result.complete ? ' · up to the signer\'s latest receipt' : ` · the signer had ${result.missing} newer record${result.missing === 1 ? '' : 's'} not in this file`}`
      : [`${c.red('✗')} these records failed the check`, ...result.problems.map((p) => `  ${plainText(p)}`)].join('\n');
    return { ok: result.ok, text, data: result };
  }
  if (action === 'send' && file === undefined) {
    only('to');
    const link = flags.to === undefined ? readLink() : null;
    if (link === null && typeof flags.to !== 'string') throw new Error('audit crumbs send: --to needs the address of your ATP Studio, or run studio connect first');
    const result = await sendCrumbs(link ? { to: link.origin, token: link.token } : { to: flags.to, token: process.env.ATP_STUDIO_TOKEN });
    return ok(result.sent ? `${c.green('✓')} sent ${result.sent} record${result.sent === 1 ? '' : 's'} to ${result.origin} · it now holds up to record ${result.last}` : `${c.green('✓')} ${result.origin} already holds every record (up to ${result.last})`, result);
  }
  return fail('usage: audit crumbs [--from n] [--limit n] · audit crumbs verify <file> [--expect-did <did>] · audit crumbs send [--to <https address>]');
}

/** A link saved outside the home that makes the decisions would look connected and stop nothing. */
function requireDecidingHome() {
  if (readServiceDeclaration() === null || atpHome() === serviceLayout().home) return;
  throw new Error('ATP Shield decides for this machine, so the connection belongs to it. An administrator must run this as the atpd account with ATP_HOME=/var/lib/atp');
}

async function studio([action, ...extra], flags) {
  for (const name of Object.keys(flags)) if (name !== 'json' && !(name === 'to' && action === 'connect')) throw new Error(`studio: unknown flag --${name}`);
  if (extra.length) throw new Error(`studio: unexpected ${extra[0]}`);
  if (action === 'connect') {
    if (typeof flags.to !== 'string') throw new Error('studio connect: --to needs the address of your ATP Studio');
    requireDecidingHome();
    const result = await connectStudio({ to: flags.to, token: process.env.ATP_STUDIO_TOKEN, did: describeIdentity()?.did });
    return ok(`${c.green('✓')} connected to ${result.origin} · before each action it would allow, the guard now asks there whether this identity was stopped\n${c.dim('If it cannot get an answer, only reading is allowed. Undo with: atp studio disconnect')}`, result);
  }
  if (action === 'status') {
    requireDecidingHome();
    const state = await stopState();
    const words = {
      unlinked: 'not connected · the guard decides alone',
      running: `${c.green('●')} connected · this identity may continue`,
      stopped: `${c.red('■')} stopped from ATP Studio · every action is refused`,
      unknown: `${c.red('○')} connected, but there was no clear answer · only reading is allowed`,
    };
    return { ok: state === 'running' || state === 'unlinked', text: words[state], data: { state } };
  }
  if (action === 'disconnect') {
    requireDecidingHome();
    disconnectStudio();
    return ok(`${c.green('✓')} not connected · the guard decides alone`, { state: 'unlinked' });
  }
  return fail('usage: studio connect --to <https address> · studio status · studio disconnect');
}

async function audit(positional, flags) {
  if (positional[0] === 'crumbs') return crumbs(positional.slice(1), flags);
  if (positional[0] === 'verify') {
    // A check that was mistyped must not pass as if it had been made.
    const known = new Set(['require-pq', 'expect-did', 'require-ml-dsa-87', 'expect-ml-dsa-87', 'witness', 'json']);
    for (const name of Object.keys(flags)) if (!known.has(name)) throw new Error(`audit verify: unknown flag --${name}`);
    if (positional.length > 1) throw new Error(`audit verify: unexpected argument "${positional[1]}" (flags start with --)`);
    let witness;
    if (flags.witness !== undefined) {
      if (typeof flags.witness !== 'string' || !flags.witness) throw new Error('audit verify: --witness needs the path of a receipt file (as printed by: atp audit head --json)');
      witness = readHead(flags.witness);
      if (witness === null) throw new Error(`audit verify: no receipt file at ${flags.witness}`);
    }
    const result = await verifyAudit({ requirePq: Boolean(flags['require-pq']), expectDid: flags['expect-did'] ?? null, requireMlDsa87: Boolean(flags['require-ml-dsa-87']), expectMlDsa87: flags['expect-ml-dsa-87'] ?? null, witness });
    const receipt = result.head.status === 'matches' ? ` · end receipt: ${result.head.signed ? 'signed, ' : 'unsigned, '}${result.head.behind ? `one record behind (record ${result.head.count})` : `matches record ${result.head.count}`}` : result.entries === 0 ? '' : ' · end receipt: none (this trail was written before receipts were kept; a cut at its end would not be seen)';
    const witnessed = witness !== undefined ? ` · witnessed receipt: record ${witness.count} is in this trail` : '';
    // Shown only when the trail has such signatures, so output for everyone else is unchanged.
    const pq87 = result.pq87Signed > 0 ? ` · ML-DSA-87: ${result.mlDsa87 === 'all' ? 'all records' : `${result.pq87Signed} of ${result.entries} records`}, key ${result.pq87Fingerprints.join(', ')}` : '';
    const text = result.ok
      ? `${c.green('✓')} ${result.entries} entries (${result.decisions} decisions, ${result.outcomes} outcomes) · chain intact · ${result.signed} signed, ${result.unsigned} unsigned · post-quantum (ML-DSA-65): ${result.postQuantum === 'all' ? 'all records' : result.postQuantum === 'partial' ? `${result.pqSigned} of ${result.entries} records` : 'none'}${pq87}${result.signerDids.length ? ` · signer ${result.signerDids.join(', ')}` : ''} · key custody: ${result.keyCustody}${receipt}${witnessed}`
      : [`${c.red('✗')} audit verification failed`, ...result.problems.map((p) => `  ${p}`)].join('\n');
    return { ok: result.ok, text, data: result };
  }
  if (positional[0] === 'head') {
    for (const name of Object.keys(flags)) if (name !== 'json') throw new Error(`audit head: unknown flag --${name}`);
    if (positional.length > 1) throw new Error(`audit head: unexpected argument "${positional[1]}"`);
    const head = readHead();
    if (head === null) return { ok: false, text: 'No end receipt yet. One is written with the next guard decision.', data: { head: null } };
    if (head.__invalid) return { ok: false, text: `${c.red('✗')} the end receipt cannot be read (${paths.auditHead()})`, data: { head: null } };
    return ok([`record ${head.count} · ${head.head}`, `${head.sig ? `signed by ${head.did}` : 'unsigned (no identity)'} at ${head.ts}`, c.dim('Keep a copy where this account cannot change it (atp audit head --json > file), then check with: atp audit verify --witness <file>')].join('\n'), head);
  }
  const limit = Number(flags.limit ?? 20);
  const entries = readEntries().slice(-Math.max(1, limit));
  if (!entries.length) return ok(c.dim('No decisions recorded yet.'), { entries: [] });
  const text = entries.map((e) => `${c.dim(plainText(e.ts ?? '?'))}  ${e.kind === 'outcome' ? c.dim(`outcome ${plainText(e.outcome)}`) : decisionBadge(e.decision)}  ${plainText(e.source ?? '').padEnd(11)} ${plainText(e.tool ?? e.name ?? e.actionType ?? '')}${e.source === 'agent' && e.agent ? c.dim(`  ${plainText(e.agent.split(':').slice(3, -2).join('/') || e.agent)}`) : ''}${e.sig ? '' : c.dim('  (unsigned)')}`).join('\n');
  return ok(text, { entries });
}

export async function runCommand(tokens, { cwd = process.cwd() } = {}) {
  const [command, ...rest] = tokens;
  let parsed;
  try {
    parsed = parseArgs(rest);
  } catch (error) {
    return fail(error.message);
  }
  const { positional, flags } = parsed;
  try {
    switch (command) {
      case undefined:
      case 'help':
        return ok(helpText(), { commands: COMMANDS.map(([usage, description]) => ({ usage, description })) });
      case 'version':
        return ok(VERSION, { version: VERSION });
      case 'doctor':
        if (positional.length || Object.keys(flags).length) return fail('usage: atp doctor [--json]');
        return doctor({ cwd });
      case 'status':
        return status(cwd);
      case 'identity':
        if (positional[0] === 'create') {
          const identity = await createIdentity({ name: flags.name ?? 'agent', domain: flags.domain ?? 'localhost', force: Boolean(flags.force) });
          return ok([`${c.green('✓')} created ${c.bold(identity.did)}`, kv([['stored', `${identity.file} (${identity.fileMode})`], ['note', 'Secret keys stay in that file; back it up privately. Audit entries are now signed.']])].join('\n'), identity);
        }
        if (positional[0] === 'show' || positional.length === 0) {
          const identity = describeIdentity();
          if (!identity) return ok(c.dim('No identity yet. Run: identity create'), { identity: null });
          return ok(kv([['did', c.bold(identity.did)], ['created', identity.created], ['e1', identity.e1Fingerprint], ['pq1', identity.pq1Fingerprint], ...(identity.mlDsa87Fingerprint ? [['ml-dsa-87', `${identity.mlDsa87Fingerprint} ${c.dim('(fingerprint; pin it with: atp audit verify --expect-ml-dsa-87)')}`]] : []), ['signs', identity.signs], ['stored', `${identity.file} (${identity.fileMode}${identity.ownerOnly ? '' : c.red(' · readable by others!')})`]]), identity);
        }
        if (positional[0] === 'add-key') {
          if (positional[1] !== 'ml-dsa-87' || positional.length !== 2) return fail('usage: identity add-key ml-dsa-87');
          const identity = await addMlDsa87Key();
          return ok([
            `${c.green('✓')} added an ML-DSA-87 key to ${c.bold(identity.did)}`,
            kv([
              ['fingerprint', identity.mlDsa87Fingerprint],
              ['signs', `${identity.signs} (every audit record from now on)`],
              ['identifier', 'unchanged; an Ed25519 and an ML-DSA-65 signature tie the new key to it'],
              ['note', 'Keep the fingerprint somewhere the signing account cannot change, and check trails with: atp audit verify --expect-ml-dsa-87 <fingerprint>'],
            ]),
          ].join('\n'), identity);
        }
        return fail('usage: identity create | identity show | identity add-key ml-dsa-87');
      case 'profile':
        if (positional[0] === 'list' || positional.length === 0) {
          const active = loadSettings(cwd).profile;
          const rows = Object.values(BUILTIN_PROFILES).map((p) => `${p.id === active ? c.green('●') : ' '} ${c.bold(p.id.padEnd(18))} ${p.description}`);
          return ok(rows.join('\n'), { active, profiles: Object.keys(BUILTIN_PROFILES) });
        }
        if (positional[0] === 'show') {
          const profile = BUILTIN_PROFILES[positional[1]];
          if (!profile) return fail(`unknown profile ${positional[1] ?? ''}`.trim());
          return ok(JSON.stringify(profile, null, 2), profile);
        }
        if (positional[0] === 'check') return profileCheck(positional[1], flags, cwd);
        return fail('usage: profile list | profile show <id> | profile check <tool|category>');
      case 'guard':
        return await guard(positional, flags, cwd);
      case 'service':
        return await service(positional, flags);
      case 'studio':
        return await studio(positional, flags);
      case 'audit':
        return await audit(positional, flags);
      case 'init': {
        const name = positional[0] ?? 'my-agent';
        const result = spawnSync('npm', ['create', 'atp-agent@latest', name], { stdio: 'inherit', cwd });
        return result.status === 0 ? ok(`${c.green('✓')} created ${name}`, { name }) : fail(`create-atp-agent exited with ${result.status}`);
      }
      default:
        return fail(`unknown command: ${command}. Try help.`);
    }
  } catch (error) {
    return fail(error.message);
  }
}
