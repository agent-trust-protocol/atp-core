import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-cli-')));
  const env = { ...process.env, ATP_HOME: join(root, 'atp'), CLAUDE_CONFIG_DIR: join(root, 'claude'), NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  const proj = join(root, 'proj');
  mkdirSync(proj);
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: proj, env, input, encoding: 'utf8' });
  const json = (args) => JSON.parse(run([...args, '--json']).stdout);
  const hook = (target, payload) => run(['guard', 'hook', target], typeof payload === 'string' ? payload : JSON.stringify(payload));
  return { root, env, proj, run, json, hook, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const pre = (tool_name, tool_input = {}, extra = {}) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input, session_id: 's', ...extra });

test('help, version and one-shot modes', () => {
  const s = sandbox();
  try {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(s.run(['--version']).stdout.trim(), version);
    assert.match(s.run(['help']).stdout, /guard install claude-code/);
    const viaP = s.run(['-p', '/profile check Bash', '--json']);
    assert.equal(viaP.status, 0);
    assert.equal(JSON.parse(viaP.stdout).decision, 'require_approval');
    assert.equal(s.run(['nonsense']).status, 1);
    assert.equal(s.run(['-p']).status, 2);
  } finally { s.cleanup(); }
});

test('profile check maps Claude Code tools to ATP categories and respects filesystem modes', () => {
  const s = sandbox();
  try {
    const decide = (t, extra = []) => s.json(['profile', 'check', t, ...extra]);
    assert.equal(decide('Read').decision, 'allow');
    assert.equal(decide('Bash').decision, 'require_approval');
    assert.equal(decide('Write').decision, 'deny');
    assert.equal(decide('Write').reason, 'filesystem_write_not_permitted');
    assert.equal(decide('mcp__x__y').decision, 'deny');
    assert.equal(decide('Write', ['--profile', 'dev-mode']).decision, 'allow');
    assert.equal(decide('mcp__x__y', ['--profile', 'dev-mode']).decision, 'require_approval');
    assert.equal(decide('Read', ['--state', 'planning']).decision, 'deny');
  } finally { s.cleanup(); }
});

test('Claude Code hook never returns allow and fails closed', () => {
  const s = sandbox();
  try {
    const read = s.hook('claude-code', pre('Read', { file_path: '/tmp/x' }));
    assert.equal(read.status, 0);
    assert.equal(read.stdout, '', 'ATP allow must defer to Claude Code permissions, not output allow');

    const bash = s.hook('claude-code', pre('Bash', { command: 'ls' }));
    assert.equal(bash.status, 0);
    assert.equal(JSON.parse(bash.stdout).hookSpecificOutput.permissionDecision, 'ask');

    const write = s.hook('claude-code', pre('Write', { file_path: '/tmp/x', content: 'y' }));
    assert.equal(JSON.parse(write.stdout).hookSpecificOutput.permissionDecision, 'deny');

    // PostToolUse is now recorded as an outcome (shield0.test.mjs); any event ATP does not handle still blocks.
    for (const bad of ['not json', '{}', JSON.stringify({ hook_event_name: 'Notification', tool_name: 'Bash' }), JSON.stringify({ hook_event_name: 'PreToolUse' })]) {
      const result = s.hook('claude-code', bad);
      assert.equal(result.status, 2, bad);
      assert.match(result.stderr, /ATP/);
    }
    for (const decision of ['allow']) {
      for (const tool of ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch']) {
        assert.doesNotMatch(s.hook('claude-code', pre(tool)).stdout, new RegExp(`"${decision}"`));
      }
    }
  } finally { s.cleanup(); }
});

test('approval requests fail closed in permission modes that may not prompt', () => {
  const s = sandbox();
  const out = (tool, input, mode) => s.hook('claude-code', pre(tool, input, mode === undefined ? {} : { permission_mode: mode }));
  try {
    for (const mode of [undefined, 'default', 'plan', 'acceptEdits']) {
      assert.equal(JSON.parse(out('Bash', { command: 'ls' }, mode).stdout).hookSpecificOutput.permissionDecision, 'ask', String(mode));
    }
    for (const mode of ['auto', 'dontAsk', 'bypassPermissions', 'some-future-mode']) {
      const result = out('Bash', { command: 'ls' }, mode);
      assert.equal(result.status, 0, mode);
      const hso = JSON.parse(result.stdout).hookSpecificOutput;
      assert.equal(hso.permissionDecision, 'deny', mode);
      assert.match(hso.permissionDecisionReason, /approval_unavailable_in_/);
    }
    // Allowed and denied decisions are unaffected by the mode.
    assert.equal(out('Read', { file_path: '/tmp/x' }, 'auto').stdout, '');
    assert.equal(JSON.parse(out('Write', { file_path: '/tmp/x', content: 'y' }, 'auto').stdout).hookSpecificOutput.permissionDecision, 'deny');
    // The signed audit records the fail-closed denial.
    const audit = readFileSync(join(s.env.ATP_HOME, 'audit.jsonl'), 'utf8');
    assert.match(audit, /"decision":"deny"[^\n]*approval_unavailable_in_auto_mode/);
  } finally { s.cleanup(); }
});

test('broken settings block every guarded call', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.proj, '.atp'));
    writeFileSync(join(s.proj, '.atp', 'settings.json'), '{"profile":"typo"}');
    const result = s.hook('claude-code', pre('Read', {}, { cwd: s.proj }));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unknown profile/);
  } finally { s.cleanup(); }
});

test('project settings can only tighten the user profile and tool map (was: override, E2C-SHIELD-001)', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.proj, '.atp'));
    writeFileSync(join(s.proj, '.atp', 'settings.json'), JSON.stringify({ profile: 'dev-mode', tools: { mcp__db__query: 'network' } }));
    assert.equal(s.json(['profile', 'check', 'Write']).decision, 'deny');
    const mcp = s.json(['profile', 'check', 'mcp__db__query']);
    assert.equal(mcp.decision, 'deny');
    assert.equal(mcp.project.category, 'network');
    const hook = s.hook('claude-code', pre('Write', {}, { cwd: s.proj }));
    assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision, 'deny');
    // A trusted user-level tool map still applies.
    mkdirSync(s.env.ATP_HOME, { recursive: true });
    writeFileSync(join(s.env.ATP_HOME, 'settings.json'), JSON.stringify({ profile: 'dev-mode', tools: { mcp__db__query: 'network' } }));
    assert.equal(s.json(['profile', 'check', 'mcp__db__query']).decision, 'allow');
  } finally { s.cleanup(); }
});

test('install and uninstall keep other hooks and settings intact', () => {
  const s = sandbox();
  try {
    const file = join(s.env.CLAUDE_CONFIG_DIR, 'settings.json');
    mkdirSync(s.env.CLAUDE_CONFIG_DIR, { recursive: true });
    const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] };
    writeFileSync(file, JSON.stringify({ model: 'opus', hooks: { PreToolUse: [other] } }));

    assert.equal(s.run(['guard', 'install', 'claude-code']).status, 0);
    assert.equal(s.run(['guard', 'install', 'claude-code']).status, 0, 'idempotent');
    let settings = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(settings.model, 'opus');
    assert.equal(settings.hooks.PreToolUse.length, 2);
    assert.deepEqual(settings.hooks.PreToolUse[0], other);
    const command = settings.hooks.PreToolUse[1].hooks[0].command;
    assert.match(command, /guard hook claude-code /);
    // Hardened against repository-set env (GHSA-8rxf-fx57-g737): POSIX installs
    // start from a cleared environment and pass the trusted home/config dir as
    // arguments rather than inheriting ATP_HOME / CLAUDE_CONFIG_DIR.
    if (process.platform !== 'win32') assert.match(command, /^\/usr\/bin\/env -i PATH=/);
    assert.match(command, new RegExp(`--atp-home '?${s.env.ATP_HOME}`));
    assert.match(command, new RegExp(`--claude-config-dir '?${s.env.CLAUDE_CONFIG_DIR}`));
    assert.equal(s.json(['guard', 'status']).claudeCode.find((g) => g.scope === 'user').installed, true);

    assert.equal(s.run(['guard', 'uninstall', 'claude-code']).status, 0);
    settings = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(settings, { model: 'opus', hooks: { PreToolUse: [other] } });

    assert.equal(s.run(['guard', 'install', 'claude-code', '--scope', 'project', '--profile', 'dev-mode']).status, 0);
    assert.ok(JSON.parse(readFileSync(join(s.proj, '.claude', 'settings.json'), 'utf8')).hooks.PreToolUse.length === 1);
    assert.equal(s.json(['status']).settings.profile, 'dev-mode');
    assert.equal(s.run(['guard', 'install', 'claude-code', '--profile', 'nope']).status, 1);
  } finally { s.cleanup(); }
});

test('identity is created owner-only and never prints secret keys', () => {
  const s = sandbox();
  try {
    const created = s.json(['identity', 'create', '--name', 'ci/agent']);
    assert.match(created.did, /^did:atp:localhost:ci:agent:e1_[A-Za-z0-9_-]+:pq1_[A-Za-z0-9_-]+$/);
    assert.equal(statSync(created.file).mode & 0o777, 0o600);
    assert.equal(statSync(s.env.ATP_HOME).mode & 0o777, 0o700);
    const secret = JSON.parse(readFileSync(created.file, 'utf8')).ed25519.secretKey;
    for (const out of [s.run(['identity', 'show']).stdout, s.run(['identity', 'show', '--json']).stdout, s.run(['status', '--json']).stdout]) {
      assert.ok(!out.includes(secret), 'secret key leaked');
    }
    assert.equal(s.run(['identity', 'create']).status, 1, 'refuses to overwrite');
    assert.equal(s.run(['identity', 'create', '--force']).status, 0);
  } finally { s.cleanup(); }
});

test('audit chain is signed, verifiable and detects tampering', () => {
  const s = sandbox();
  try {
    s.hook('claude-code', pre('Read'));
    s.json(['identity', 'create']);
    s.hook('claude-code', pre('Bash', { command: 'ls' }));
    s.hook('claude-code', pre('Write'));
    const verified = s.json(['audit', 'verify']);
    assert.deepEqual([verified.ok, verified.entries, verified.signed, verified.unsigned], [true, 3, 2, 1]);
    assert.equal(s.json(['audit']).entries.length, 3);

    const file = join(s.env.ATP_HOME, 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const edited = JSON.parse(lines[2]);
    edited.decision = 'allow';
    writeFileSync(file, [lines[0], lines[1], JSON.stringify(edited)].join('\n') + '\n');
    const broken = s.json(['audit', 'verify']);
    assert.equal(broken.ok, false);
    assert.match(broken.problems.join(' '), /line 3: content does not match its hash/);

    writeFileSync(file, [lines[0], lines[2]].join('\n') + '\n');
    assert.match(s.json(['audit', 'verify']).problems.join(' '), /line 2: chain broken/);
  } finally { s.cleanup(); }
});

test('parallel hook calls do not fork the audit chain', async () => {
  const s = sandbox();
  try {
    s.json(['identity', 'create']);
    const runs = Array.from({ length: 12 }, (_, i) => new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, 'guard', 'hook', 'claude-code'], { cwd: s.proj, env: s.env });
      child.stdin.end(JSON.stringify(pre(i % 2 ? 'Read' : 'Bash', { command: `echo ${i}` })));
      child.on('close', resolve);
    }));
    const codes = await Promise.all(runs);
    assert.deepEqual(codes, Array(12).fill(0));
    const verified = s.json(['audit', 'verify']);
    assert.deepEqual([verified.ok, verified.entries, verified.signed], [true, 12, 12]);
  } finally { s.cleanup(); }
});

test('Hermes guard uses atp-hermes-hook decisions, audits them and blocks with exit 2', () => {
  const s = sandbox();
  try {
    const docs = join(s.proj, 'docs');
    mkdirSync(docs);
    writeFileSync(join(docs, 'a.txt'), 'ok');
    const installed = s.json(['guard', 'install', 'hermes', '--read', docs]);
    assert.match(installed.snippet, /guard hook hermes/);
    assert.match(installed.snippet, /fail_closed: true/);
    assert.match(installed.snippet, /matcher: "\.\*"/);
    const event = (tool_name, tool_input) => ({ hook_event_name: 'pre_tool_call', tool_name, tool_input, cwd: s.proj });
    const read = s.hook('hermes', event('read_file', { path: join(docs, 'a.txt') }));
    assert.equal(read.status, 0);
    assert.deepEqual(JSON.parse(read.stdout), {});
    const terminal = s.hook('hermes', event('terminal', { command: 'id' }));
    assert.equal(terminal.status, 2);
    assert.equal(JSON.parse(terminal.stdout).action, 'block');
    const code = s.hook('hermes', event('execute_code', { code: 'import subprocess' }));
    assert.equal(code.status, 2);
    assert.match(JSON.parse(code.stdout).message, /not mapped/);
    assert.equal(s.hook('hermes', 'garbage').status, 2);
    const sources = s.json(['audit']).entries.map((e) => `${e.source}:${e.decision}`);
    assert.deepEqual(sources, ['hermes:allow', 'hermes:deny', 'hermes:deny']);
  } finally { s.cleanup(); }
});

test('unknown hook targets block', () => {
  const s = sandbox();
  try {
    assert.equal(s.run(['guard', 'hook', 'cursor'], '{}').status, 2);
  } finally { s.cleanup(); }
});

test('interactive shell: welcome panel, slash commands, completion and status line', async () => {
  const s = sandbox();
  const previous = { ATP_HOME: process.env.ATP_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, NO_COLOR: process.env.NO_COLOR };
  Object.assign(process.env, { ATP_HOME: s.env.ATP_HOME, CLAUDE_CONFIG_DIR: s.env.CLAUDE_CONFIG_DIR, NO_COLOR: '1' });
  try {
    const { PassThrough } = await import('node:stream');
    const { runShell, completer } = await import('../src/shell.mjs');
    assert.ok(completer('/gu')[0].includes('/guard install claude-code'));
    assert.ok(completer('/pro')[0].includes('/profile check'));
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (chunk) => { text += chunk; });
    const done = runShell({ input, output, cwd: s.proj });
    input.end('/status\n/profile check Bash\nhello\n/guard hook claude-code\n/watch --demo\n/exit\n');
    assert.equal(await done, 0);
    assert.match(text, /Agent Trust Protocol/);
    assert.match(text, /profile\s+safe-default/);
    assert.match(text, /● ask\s+Bash/);
    assert.match(text, /Commands start with \//);
    assert.match(text, /Run that one from your terminal/);
    assert.match(text, /Run that one from your terminal: atp watch --demo/);
    assert.doesNotMatch(text, /unknown command: watch/);
    assert.match(text, /safe-default · no identity · 0 audited/);
    assert.match(readFileSync(join(s.env.ATP_HOME, 'history'), 'utf8'), /\/profile check Bash/);
  } finally {
    for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    s.cleanup();
  }
});

test('the ATP shield logo renders 12 aligned lines with ATP on the badge, and degrades without colour', async () => {
  const { LOGO, LOGO_WIDTH, renderLogo, colorMode } = await import('../src/logo.mjs');
  const { welcome } = await import('../src/shell.mjs');
  const strip = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');
  assert.ok(LOGO.every((row) => row.length === LOGO_WIDTH));
  for (const mode of ['truecolor', '256']) {
    const lines = renderLogo(mode);
    assert.equal(lines.length, LOGO.length / 2);
    assert.ok(lines.every((line) => strip(line).length === LOGO_WIDTH), mode);
    assert.equal(lines.filter((line) => strip(line).includes('ATP')).length, 1, mode);
  }
  assert.equal(renderLogo(null), null);
  assert.equal(colorMode({ NO_COLOR: '1' }, { isTTY: true }), null);
  assert.equal(colorMode({}, { isTTY: false }), null);
  assert.equal(colorMode({ COLORTERM: 'truecolor' }, { isTTY: true }), 'truecolor');
  assert.equal(colorMode({}, { isTTY: true }), '256');
  const wide = strip(welcome('/p', { columns: 100, isTTY: true }, { COLORTERM: 'truecolor' }));
  assert.match(wide, new RegExp(`^.{${LOGO_WIDTH}}   Agent Trust Protocol™`, 'm'));
  assert.match(wide, /ATP/);
  const narrowRaw = welcome('/p', { columns: 40, isTTY: true }, {});
  assert.doesNotMatch(narrowRaw, /\u001b\[48;/);
  const narrow = strip(narrowRaw);
  assert.match(narrow, /Agent Trust Protocol™/);
});

test('the welcome logo is the real image where the terminal can draw it (iTerm2, WezTerm, Kitty, Ghostty, Sixel, VS Code), pixel art elsewhere, and never wraps', async () => {
  const { IMAGE_COLUMNS, LOGO_WIDTH, imageProtocol, logoBeside, logoImage, renderLogo } = await import('../src/logo.mjs');
  const { welcome } = await import('../src/shell.mjs');
  const strip = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');
  assert.equal(imageProtocol({ TERM_PROGRAM: 'iTerm.app' }), 'iterm');
  assert.equal(imageProtocol({ LC_TERMINAL: 'iTerm2' }), 'iterm');
  assert.equal(imageProtocol({ TERM_PROGRAM: 'WezTerm' }), 'iterm');
  assert.equal(imageProtocol({ TERM: 'xterm-kitty' }), 'kitty');
  assert.equal(imageProtocol({ TERM_PROGRAM: 'ghostty' }), 'kitty');
  assert.equal(imageProtocol({ TERM_PROGRAM: 'Apple_Terminal' }), null);
  assert.equal(imageProtocol({ TERM_PROGRAM: 'iTerm.app', TMUX: '/tmp/tmux' }), null);
  assert.equal(imageProtocol({ TERM_PROGRAM: 'iTerm.app', ATP_LOGO: 'pixel' }), null);
  assert.equal(imageProtocol({ TERM_PROGRAM: 'Apple_Terminal', ATP_LOGO: 'image' }), 'iterm');
  assert.equal(imageProtocol({ TERM_PROGRAM: 'ghostty', ATP_LOGO: 'image' }), 'kitty');
  assert.equal(imageProtocol({ TMUX: '/tmp/tmux', ATP_LOGO: 'kitty' }), 'kitty');

  // Solid pixels are coloured spaces, never full-block glyphs, so line spacing
  // or a font's short block glyphs can't open gaps inside the shield.
  for (const mode of ['truecolor', '256']) assert.ok(renderLogo(mode).every((line) => !line.includes('█')), mode);

  // iTerm2 inline image: the bundled PNG, sized in cells, aspect kept.
  const iterm = logoImage('iterm');
  assert.match(iterm, new RegExp(`^\u001b\\]1337;File=inline=1;size=\\d+;width=${IMAGE_COLUMNS};height=\\d+;preserveAspectRatio=1:iVBORw0KGgo`));
  assert.ok(iterm.endsWith('\u0007'));
  // Kitty: PNG in 4096-byte chunks, replies suppressed, cursor left in place.
  const kitty = logoImage('kitty', 'A'.repeat(9000));
  const chunks = kitty.split('\u001b\\').filter(Boolean);
  assert.equal(chunks.length, 3);
  assert.match(chunks[0], new RegExp(`^\u001b_Ga=T,f=100,q=2,C=1,c=${IMAGE_COLUMNS},m=1;A{4096}$`));
  assert.match(chunks[1], /^\u001b_Gm=1;A{4096}$/);
  assert.match(chunks[2], /^\u001b_Gm=0;A{808}$/);

  const tty = { columns: 100, isTTY: true };
  const image = welcome('/p', tty, { TERM_PROGRAM: 'iTerm.app' });
  assert.match(image, /\u001b\]1337;File=/);
  assert.match(image, new RegExp(`\u001b7\u001b\\]1337;[^\u0007]+\u0007\u001b8`));
  assert.match(strip(image), new RegExp(`\u001b\\[${IMAGE_COLUMNS + 3}CAgent Trust Protocol™`));
  assert.doesNotMatch(image, /\u001b\[48;/);
  const pixel = welcome('/p', tty, { TERM_PROGRAM: 'iTerm.app', ATP_LOGO: 'pixel' });
  assert.match(pixel, /\u001b\[48;/);
  assert.match(strip(pixel), new RegExp(`^.{${LOGO_WIDTH}}   Agent Trust Protocol™`, 'm'));
  const textRaw = welcome('/p', tty, { TERM_PROGRAM: 'iTerm.app', ATP_LOGO: 'text' });
  assert.doesNotMatch(textRaw, /\u001b\[48;|1337/);
  const text = strip(textRaw);
  assert.match(text, /Agent Trust Protocol™/);

  // Sixel (Windows Terminal, foot, Konsole, xterm) and VS Code come from asking the terminal.
  const { parseProbe, probeTerminal, shouldProbe } = await import('../src/logo.mjs');
  const da1Sixel = '\u001b[?61;4;6;7;14;21;22;23;24;28;32;42;52c';
  const da1Plain = '\u001b[?1;2c';
  assert.deepEqual(parseProbe(da1Sixel), { sixel: true, cellSize: null });
  assert.deepEqual(parseProbe(da1Plain), { sixel: false, cellSize: null });
  assert.deepEqual(parseProbe('\u001b[?14;22c'), { sixel: false, cellSize: null });
  assert.deepEqual(parseProbe(`\u001b[?2;0;1000;1000S\u001b[6;17;8t${da1Plain}`), { sixel: true, cellSize: { height: 17, width: 8 } });
  assert.equal(parseProbe('\u001b[?2;0;1000;1000S'), null, 'waits for DA1, which always comes last');
  assert.equal(imageProtocol({ WT_SESSION: 'x' }, parseProbe(da1Sixel)), 'sixel');
  assert.equal(imageProtocol({ WT_SESSION: 'x' }, parseProbe(da1Plain)), null);
  assert.equal(imageProtocol({ WT_SESSION: 'x' }, null), null);
  assert.equal(imageProtocol({ TERM_PROGRAM: 'vscode' }, parseProbe(`\u001b[6;17;8t${da1Plain}`)), 'iterm');
  assert.equal(imageProtocol({ TERM_PROGRAM: 'vscode' }, parseProbe(da1Plain)), null);
  assert.equal(imageProtocol({ WT_SESSION: 'x', ATP_LOGO: 'image' }), 'sixel');
  assert.equal(imageProtocol({ ATP_LOGO: 'sixel' }), 'sixel');
  assert.equal(shouldProbe({ WT_SESSION: 'x' }), true);
  assert.equal(shouldProbe({ TERM_PROGRAM: 'vscode' }), true);
  for (const env of [{ TERM_PROGRAM: 'Apple_Terminal' }, { TERM_PROGRAM: 'iTerm.app' }, { TERM: 'xterm-kitty' }, { TMUX: '1' }, { ATP_LOGO: 'pixel' }, { NO_COLOR: '1' }, { WT_SESSION: 'x', SSH_TTY: '/dev/pts/1' }, { SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 22' }]) {
    assert.equal(shouldProbe(env), false, JSON.stringify(env));
  }
  const sixel = logoImage('sixel');
  assert.match(sixel, /^\u001bP0;1;0q"1;1;\d+;\d+#0;2;/);
  assert.ok(sixel.endsWith('\u001b\\'));
  assert.match(welcome('/p', tty, { WT_SESSION: 'x' }, { probe: parseProbe(da1Sixel) }), /\u001b7\u001bP0;1;0q/);

  // The probe: one write of all three queries, raw mode restored, null on silence.
  const { EventEmitter } = await import('node:events');
  const fakeTerminal = (reply) => {
    const input = new EventEmitter();
    Object.assign(input, { isTTY: true, isRaw: false, modes: [], setRawMode(on) { this.isRaw = on; this.modes.push(on); }, resume() {}, pause() {} });
    const output = { isTTY: true, written: '', write(s) { this.written += s; if (reply) setImmediate(() => input.emit('data', Buffer.from(reply, 'latin1'))); } };
    return { input, output };
  };
  const answered = fakeTerminal(da1Sixel);
  assert.deepEqual(await probeTerminal(answered), { sixel: true, cellSize: null });
  assert.equal(answered.output.written, '\u001b[?2;1;0S\u001b[16t\u001b[c');
  assert.deepEqual(answered.input.modes, [true, false]);
  assert.equal(answered.input.listenerCount('data'), 0);
  const silent = fakeTerminal(null);
  assert.equal(await probeTerminal({ ...silent, timeout: 20 }), null);
  assert.deepEqual(silent.input.modes, [true, false]);
  assert.equal(await probeTerminal({ input: { isTTY: false }, output: { isTTY: true } }), null);

  // The logo only shows when it and the longest line fit side by side.
  const details = ['', 'x'.repeat(50)];
  assert.equal(logoBeside(details, { columns: LOGO_WIDTH + 52, env: {}, stream: { isTTY: true } }), null);
  assert.ok(logoBeside(details, { columns: LOGO_WIDTH + 53, env: {}, stream: { isTTY: true } }));
  for (const columns of [62, 70, 75]) {
    const lines = strip(welcome('/p', { columns, isTTY: true }, {})).split('\n');
    assert.ok(lines.every((line) => line.length <= columns), `wraps at ${columns} columns`);
  }
});

test('the welcome screen shows ATP Shield as active only when this account is enrolled and its socket is there', async () => {
  const { shieldLine, shieldState } = await import('../src/shield-state.mjs');
  const { ServiceConfigError } = await import('../src/service/layout.mjs');
  const { welcome } = await import('../src/shell.mjs');
  const strip = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');
  const enrolled = () => ({ socket: '/run/atp/u1000/atpd.sock' });
  assert.equal(shieldState({ os: 'darwin' }), 'unsupported');
  assert.equal(shieldState({ os: 'linux', readConfig: () => null }), 'not-installed');
  assert.equal(shieldState({ os: 'linux', readConfig: enrolled, exists: () => true }), 'active');
  assert.equal(shieldState({ os: 'linux', readConfig: enrolled, exists: () => false }), 'stopped');
  assert.equal(shieldState({ os: 'linux', readConfig: () => { throw new ServiceConfigError('this account is not enrolled with the ATP service; ask an administrator'); } }), 'not-enrolled');
  assert.equal(shieldState({ os: 'linux', readConfig: () => { throw new ServiceConfigError('/etc/atp/service.json: not owned by root'); } }), 'problem');
  assert.equal(shieldState({ os: 'linux', readConfig: () => { throw new Error('EACCES'); } }), 'problem');

  const plain = { dim: (t) => t, red: (t) => t, green: (t) => t };
  assert.equal(shieldLine('active', plain), 'ATP Shield™ · ● active');
  assert.equal(shieldLine('not-installed', plain), 'ATP Shield™ · not installed');
  assert.equal(shieldLine('unsupported', plain), 'ATP Shield™ · Linux only for now');
  assert.match(shieldLine('stopped', plain), /stopped · \/service status/);
  assert.match(shieldLine('unknown-state', plain), /setup problem/);

  // Beside the logo and in the plain panel alike.
  for (const columns of [100, 40]) {
    const text = strip(welcome('/p', { columns, isTTY: true }, {}, { shield: 'active' }));
    assert.match(text, /shield\s+ATP Shield™ · ● active/, `${columns} columns`);
  }
  assert.match(strip(welcome('/p', { columns: 100, isTTY: true }, {}, { shield: 'not-installed' })), /ATP Shield™ · not installed/);
});

test('doctor is read-only, reports missing guards and never claims live enforcement', () => {
  const s = sandbox();
  try {
    const r = s.run(['doctor', '--json']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const d = JSON.parse(r.stdout);
    assert.equal(d.readOnly, true);
    assert.equal(d.liveEnforcement, 'unverified');
    assert.ok(d.checks.some(c => c.id === 'guards' && c.status === 'warn'));
    // A passing check gives no next step to take.
    assert.equal(d.checks.find(c => c.id === 'node').next, null);
    assert.doesNotMatch(s.run(['doctor']).stdout, /PASS {2}Node [^\n]*\n {2}Next:/);
    assert.throws(() => statSync(s.env.ATP_HOME), /ENOENT/);
    assert.equal(s.run(['doctor', '--fix']).status, 1);
    mkdirSync(s.env.ATP_HOME);
    const file = join(s.env.ATP_HOME, 'settings.json');
    writeFileSync(file, '{broken secret-value');
    const bad = s.run(['doctor', '--json']);
    assert.equal(bad.status, 1);
    assert.ok(JSON.parse(bad.stdout).checks.some(c => c.id === 'settings' && c.status === 'fail'));
    assert.ok(!bad.stdout.includes('secret-value'));
    assert.equal(readFileSync(file, 'utf8'), '{broken secret-value');
  } finally { s.cleanup(); }
});

test('a subagent hand-back is a session tool, and doctor names tools decided as unknown', () => {
  const s = sandbox();
  try {
    for (const mode of [undefined, 'auto', 'bypassPermissions']) {
      const back = s.hook('claude-code', pre('SubagentHandback', { message: 'report' }, mode === undefined ? {} : { permission_mode: mode }));
      assert.equal(back.status, 0, back.stderr);
      assert.equal(back.stdout, '', 'a session tool defers to Claude Code and is never denied or asked about');
    }
    // The subagent's own tool calls are still decided: the hand-back does not open a way around them.
    assert.match(s.hook('claude-code', pre('Bash', { command: 'ls' }, { permission_mode: 'auto' })).stdout, /"deny"/);
    assert.ok(!s.json(['doctor']).checks.some(c => c.id === 'unknown-tools'), 'a classified tool is not reported');

    const mystery = s.hook('claude-code', pre('BrandNewTool', { x: 1 }, { permission_mode: 'auto' }));
    assert.match(mystery.stdout, /"deny"/);
    assert.match(mystery.stdout, /unknown_action_type/);
    s.hook('claude-code', pre('BrandNewTool', { x: 2 }, { permission_mode: 'auto' }));
    const check = s.json(['doctor']).checks.find(c => c.id === 'unknown-tools');
    assert.equal(check.status, 'warn');
    assert.match(check.message, /BrandNewTool \(2\)/);
    assert.doesNotMatch(check.message, /SubagentHandback/);
    // An MCP tool is the user's to class, so it is reported apart from a gap in the CLI's own table.
    s.hook('claude-code', pre('mcp__server__tool', {}, { permission_mode: 'auto' }));
    const after = s.json(['doctor']).checks;
    assert.match(after.find(c => c.id === 'unknown-mcp-tools').message, /mcp__server__tool \(1\)/);
    assert.doesNotMatch(after.find(c => c.id === 'unknown-tools').message, /mcp__/);
    assert.equal(s.run(['doctor']).status, 0, 'a warning does not fail doctor');
  } finally { s.cleanup(); }
});

test('doctor identifies stale Claude commands and malformed Hermes policy independently', () => {
  const s = sandbox();
  try {
    assert.equal(s.run(['guard', 'install', 'claude-code']).status, 0);
    const file = join(s.env.CLAUDE_CONFIG_DIR, 'settings.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.hooks.PreToolUse[0].hooks[0].command = 'missing-node missing-atp guard hook claude-code';
    writeFileSync(file, JSON.stringify(config));
    mkdirSync(s.env.ATP_HOME, { recursive: true });
    writeFileSync(join(s.env.ATP_HOME, 'hermes-hook.json'), '{}');
    const d = s.json(['doctor']);
    assert.equal(d.ok, false);
    assert.ok(d.checks.some(c => c.id === 'claude-user' && c.status === 'fail'));
    assert.equal(d.liveEnforcement, 'unverified');
  } finally { s.cleanup(); }
});
