// Shield-1 step 2: the hook and a real ATP service process, end to end.
// The service runs as a child process with its own ATP home; the hook runs in
// this process with a different ATP home (the guarded user's), as it would
// under a different account.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runClaudeHook } from '../src/hook.mjs';
import { callService, SERVICE_PROTOCOL } from '../src/service/client.mjs';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const posix = process.platform !== 'win32';
const sink = () => { const chunks = []; return { write: (c) => { chunks.push(String(c)); return true; }, text: () => chunks.join('') }; };

async function world({ serviceSettings = { profile: 'safe-default' }, identity = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-svc-')));
  const serviceHome = join(root, 'service-home');
  const userHome = join(root, 'user-atp');
  const claudeDir = join(root, 'user-claude');
  const proj = join(root, 'proj');
  for (const dir of [serviceHome, userHome, claudeDir, proj]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(serviceHome, 'settings.json'), JSON.stringify(serviceSettings));
  const env = { ...process.env, ATP_HOME: serviceHome, NO_COLOR: '1' };
  if (identity) {
    const made = await new Promise((resolve) => { const p = spawn(process.execPath, [BIN, 'identity', 'create'], { env, stdio: 'ignore' }); p.on('exit', resolve); });
    assert.equal(made, 0);
  }
  const socket = join(root, 'atpd.sock');
  let child;
  const start = () => new Promise((resolve, reject) => {
    child = spawn(process.execPath, [BIN, 'service', 'run', '--socket', socket], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { err += chunk; if (err.includes('listening on')) resolve(); });
    child.on('exit', (code) => reject(new Error(`service exited ${code}: ${err}`)));
  });
  const stop = () => new Promise((resolve) => { if (!child || child.exitCode !== null) return resolve(); child.removeAllListeners('exit'); child.on('exit', resolve); child.kill('SIGTERM'); });
  await start();
  // The hook side: the guarded user's own (different) ATP home and Claude directory.
  const saved = { ATP_HOME: process.env.ATP_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.ATP_HOME = userHome;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  const hook = async (payload) => {
    const stdout = sink(); const stderr = sink();
    const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify(payload), serviceConfig: { socket } });
    const out = stdout.text();
    return { code, err: stderr.text(), decision: out ? JSON.parse(out).hookSpecificOutput?.permissionDecision : (code === 2 ? 'block' : 'defer') };
  };
  const audit = () => (existsSync(join(serviceHome, 'audit.jsonl')) ? readFileSync(join(serviceHome, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const cleanup = async () => {
    await stop();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  };
  const signal = (name) => child.kill(name);
  return { root, serviceHome, userHome, claudeDir, proj, socket, hook, audit, start, stop, cleanup, signal };
}

const pre = (w, tool, tool_input, extra = {}) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input, cwd: w.proj, session_id: 's', tool_use_id: `t-${tool}`, ...extra });

test('E2C-SHIELD-110: the service decides under its own policy and keeps the signed record in its own home', { skip: !posix }, async () => {
  const w = await world();
  try {
    const r = await w.hook(pre(w, 'Write', { file_path: join(w.proj, 'w.txt'), content: 'x' }));
    assert.equal(r.code, 0);
    assert.equal(r.decision, 'deny');
    const entries = w.audit();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'decision');
    assert.equal(entries[0].decision, 'deny');
    assert.equal(entries[0].custody, 'service');
    assert.equal(entries[0].requester, 'unverified');
    assert.ok(entries[0].sig, 'the service signs with its own key');
    assert.equal(entries[0].sigAlg, 'Ed25519+ML-DSA-65');
    assert.ok(entries[0].pqSig && entries[0].pqSigner, 'and with its ML-DSA-65 key');
    // Nothing is decided, signed or recorded in the guarded user's home.
    assert.ok(!existsSync(join(w.userHome, 'audit.jsonl')));
    assert.ok(!existsSync(join(w.userHome, 'identity.json')));
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-111: the guarded user\'s own settings cannot loosen the service policy', { skip: !posix }, async () => {
  const w = await world();
  try {
    writeFileSync(join(w.userHome, 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));      // would allow Write in local mode
    mkdirSync(join(w.proj, '.atp'));
    writeFileSync(join(w.proj, '.atp', 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));   // project layer may only tighten
    const r = await w.hook(pre(w, 'Write', { file_path: join(w.proj, 'w.txt'), content: 'x' }));
    assert.equal(r.decision, 'deny');
    assert.equal(w.audit()[0].profile, 'safe-default');
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-112: a project layer can still tighten, and a broken one blocks', { skip: !posix }, async () => {
  const w = await world({ serviceSettings: { profile: 'dev-mode' } });
  try {
    const target = { file_path: join(w.proj, 'w.txt'), content: 'x' };
    assert.equal((await w.hook(pre(w, 'Write', target))).decision, 'defer');                           // dev-mode allows
    mkdirSync(join(w.proj, '.atp'));
    writeFileSync(join(w.proj, '.atp', 'settings.json'), JSON.stringify({ profile: 'safe-default' }));
    assert.equal((await w.hook(pre(w, 'Write', target))).decision, 'deny');                            // tightened
    writeFileSync(join(w.proj, '.atp', 'settings.json'), '{broken');
    const r = await w.hook(pre(w, 'Write', target));
    assert.equal(r.code, 2);
    assert.match(r.err, /blocking/);
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-113: file tools cannot reach the service home or the user ATP home, including through a symlink', { skip: !posix }, async () => {
  const w = await world({ serviceSettings: { profile: 'dev-mode' } });
  try {
    assert.equal((await w.hook(pre(w, 'Read', { file_path: join(w.proj, 'ok.txt') }))).decision, 'defer');
    assert.equal((await w.hook(pre(w, 'Read', { file_path: join(w.serviceHome, 'identity.json') }))).decision, 'deny');
    assert.equal((await w.hook(pre(w, 'Read', { file_path: join(w.userHome, 'settings.json') }))).decision, 'deny');
    symlinkSync(w.serviceHome, join(w.proj, 'link'));
    assert.equal((await w.hook(pre(w, 'Read', { file_path: join(w.proj, 'link', 'identity.json') }))).decision, 'deny');
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-114: service down blocks; service back decides again; outcomes are recorded and linked', { skip: !posix }, async () => {
  const w = await world();
  try {
    const call = pre(w, 'Write', { file_path: join(w.proj, 'w.txt'), content: 'x' });
    await w.stop();
    const down = await w.hook(call);
    assert.equal(down.code, 2);
    assert.match(down.err, /service unavailable/);
    assert.equal(w.audit().length, 0);
    await w.start();
    assert.equal((await w.hook(call)).decision, 'deny');
    const post = await w.hook({ hook_event_name: 'PostToolUseFailure', tool_name: 'Write', tool_use_id: call.tool_use_id, session_id: 's', cwd: w.proj });
    assert.equal(post.code, 0);
    const entries = w.audit();
    assert.deepEqual(entries.map((e) => e.kind), ['decision', 'outcome']);
    assert.equal(entries[1].toolUseId, call.tool_use_id);
    assert.equal(entries[1].prev, entries[0].hash);
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-115: malformed or incomplete requests get an error, never a decision', { skip: !posix }, async () => {
  const w = await world({ serviceSettings: { profile: 'dev-mode' } });
  try {
    const svc = { socket: w.socket };
    const payload = pre(w, 'Read', { file_path: join(w.proj, 'a.txt') });
    const good = { cwd: w.proj, home: w.root, atpHome: w.userHome, claudeConfigDir: w.claudeDir, realPaths: { [w.userHome]: w.userHome, [w.claudeDir]: w.claudeDir, [join(w.proj, 'a.txt')]: join(w.proj, 'a.txt') } };
    assert.equal((await callService(svc, 'claude.decide', { payload, context: good })).result.exitCode, 0);
    await assert.rejects(callService(svc, 'claude.decide', { payload }), /service refused/);
    await assert.rejects(callService(svc, 'claude.decide', { payload, context: { ...good, cwd: 'relative' } }), /absolute path/);
    // The hook must supply the resolved form of every path the decision touches.
    await assert.rejects(callService(svc, 'claude.decide', { payload, context: { ...good, realPaths: { [w.userHome]: w.userHome, [w.claudeDir]: w.claudeDir } } }), /missing a path/);
    await assert.rejects(callService(svc, 'nope', {}), /unknown method/);
    await assert.rejects(callService(svc, 'claude.outcome', { payload }), /service refused/);
    assert.deepEqual((await callService(svc, 'ping', {})).result, { ok: true });
    // Raw garbage on the socket.
    const raw = await new Promise((resolve) => { const c = createConnection({ path: w.socket }); let b = ''; c.setEncoding('utf8'); c.on('connect', () => c.write('not json\n')); c.on('data', (d) => { b += d; }); c.on('close', () => resolve(b)); });
    assert.equal(JSON.parse(raw).error, 'request is not JSON');
    assert.equal(JSON.parse(raw).protocol, SERVICE_PROTOCOL);
    assert.equal(w.audit().length, 1, 'only the one well-formed decision was recorded');
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-116: concurrent decisions keep one unbroken audit chain', { skip: !posix }, async () => {
  const w = await world();
  try {
    const calls = Array.from({ length: 12 }, (_, i) => w.hook(pre(w, 'Write', { file_path: join(w.proj, `f${i}.txt`), content: 'x' }, { tool_use_id: `t${i}` })));
    const results = await Promise.all(calls);
    assert.ok(results.every((r) => r.decision === 'deny'));
    const entries = w.audit();
    assert.equal(entries.length, 12);
    for (let i = 1; i < entries.length; i += 1) assert.equal(entries[i].prev, entries[i - 1].hash);
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-117: a second service cannot take over a live socket', { skip: !posix }, async () => {
  const w = await world();
  try {
    const second = spawn(process.execPath, [BIN, 'service', 'run', '--socket', w.socket], { env: { ...process.env, ATP_HOME: w.serviceHome }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; second.stderr.setEncoding('utf8'); second.stderr.on('data', (c) => { err += c; });
    const code = await new Promise((resolve) => second.on('exit', resolve));
    assert.equal(code, 1);
    assert.match(err, /already listening/);
    assert.equal((await w.hook(pre(w, 'Write', { file_path: join(w.proj, 'w.txt'), content: 'x' }))).decision, 'deny');
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-118: a decision the service cannot record is not given', { skip: !posix }, async () => {
  const w = await world({ serviceSettings: { profile: 'dev-mode' } });
  try {
    const call = pre(w, 'Read', { file_path: join(w.proj, 'ok.txt') });
    assert.equal((await w.hook(call)).decision, 'defer');             // recorded, then allowed through
    rmSync(join(w.serviceHome, 'audit.jsonl'));
    mkdirSync(join(w.serviceHome, 'audit.jsonl'));                    // the trail can no longer be appended to
    const r = await w.hook(call);
    assert.equal(r.code, 2);
    assert.match(r.err, /service unavailable \(service refused: internal error\)/);
  } finally { await w.cleanup(); }
});

test('E2C-SHIELD-119: a decision the hook never received is not left in the trail as if it had been', { skip: !posix }, async () => {
  const w = await world({ serviceSettings: { profile: 'dev-mode' } });
  try {
    const payload = pre(w, 'Read', { file_path: join(w.proj, 'a.txt') });
    const context = { cwd: w.proj, home: w.root, atpHome: w.userHome, claudeConfigDir: w.claudeDir, realPaths: { [w.userHome]: w.userHome, [w.claudeDir]: w.claudeDir, [join(w.proj, 'a.txt')]: join(w.proj, 'a.txt') } };
    w.signal('SIGSTOP');                                              // the service is frozen
    await assert.rejects(callService({ socket: w.socket }, 'claude.decide', { payload, context }, { timeoutMs: 200 }), /timed out/);
    w.signal('SIGCONT');                                              // it wakes up with the abandoned request waiting
    await new Promise((resolve) => setTimeout(resolve, 600));
    const kinds = w.audit().map((e) => e.kind);
    assert.ok(!kinds.includes('decision') || kinds.includes('undelivered'), `the trail must not show a bare decision for a call the hook blocked: ${kinds}`);
    // The service still works afterwards.
    assert.equal((await callService({ socket: w.socket }, 'claude.decide', { payload, context })).result.exitCode, 0);
  } finally { await w.cleanup(); }
});
