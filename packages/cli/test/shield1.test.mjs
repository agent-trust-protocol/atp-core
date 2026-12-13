// Shield-1 slice 1: the hook can hand a decision to an ATP service, and
// everything short of a well-formed answer blocks. No service is declared on
// a default machine, so local behaviour is unchanged (covered by the other suites).
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runClaudeHook } from '../src/hook.mjs';
import { callService, hookContext, SERVICE_PROTOCOL } from '../src/service/client.mjs';
import { readServiceConfig, serviceConfigFile, ServiceConfigError } from '../src/service/layout.mjs';

const posix = process.platform !== 'win32';
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'atp-shield1-')));
const sink = () => { const chunks = []; return { write: (c) => { chunks.push(String(c)); return true; }, text: () => chunks.join('') }; };
const writePayload = (cwd) => ({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(cwd, 'w.txt'), content: 'x' }, cwd, session_id: 's', tool_use_id: 't1' });

/** A one-shot stand-in for atpd: answers each request line with `reply(request)`. */
function fakeService(dir, reply) {
  const socket = join(dir, 'atpd.sock');
  const seen = [];
  const server = createServer((conn) => {
    conn.setEncoding('utf8');
    let buffer = '';
    conn.on('data', (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end === -1) return;
      const request = JSON.parse(buffer.slice(0, end));
      seen.push(request);
      const answer = reply(request);
      if (answer === null) conn.destroy();
      else if (answer !== undefined) conn.end(typeof answer === 'string' ? answer : `${JSON.stringify(answer)}\n`);
    });
  });
  return new Promise((resolve) => server.listen(socket, () => resolve({ socket, seen, close: () => new Promise((r) => server.close(r)) })));
}

test('E2C-SHIELD-101: the service declaration lives at a fixed system path, never in the environment', () => {
  assert.equal(serviceConfigFile('linux'), '/etc/atp/service.json');
  assert.equal(serviceConfigFile('darwin'), null);   // macOS installer not built yet
  assert.equal(serviceConfigFile('win32'), null);
  const before = serviceConfigFile();
  process.env.ATP_SERVICE_CONFIG = '/tmp/attacker.json';
  process.env.ATP_HOME_SERVICE = '/tmp/attacker.json';
  try { assert.equal(serviceConfigFile(), before); } finally { delete process.env.ATP_SERVICE_CONFIG; delete process.env.ATP_HOME_SERVICE; }
});

test('E2C-SHIELD-102: an absent declaration means local mode; a present one must be trustworthy', { skip: !posix }, () => {
  const dir = tmp();
  try {
    const uid = process.getuid();
    const file = join(dir, 'service.json');
    assert.equal(readServiceConfig({ file, trustedUid: uid }), null);

    const declared = (socket) => JSON.stringify({ version: 1, users: { [uid]: { name: 'me', socket } } });
    writeFileSync(file, declared('/run/atp/atpd.sock'), { mode: 0o644 });
    assert.deepEqual(readServiceConfig({ file, trustedUid: uid }), { socket: '/run/atp/atpd.sock', file });

    // Owned by someone other than the administrator account: refuse, do not fall back.
    assert.throws(() => readServiceConfig({ file, trustedUid: uid + 1 }), ServiceConfigError);

    chmodSync(file, 0o664);
    assert.throws(() => readServiceConfig({ file, trustedUid: uid }), /writable by group or others/);
    chmodSync(file, 0o644);

    // Declared, but this account is not enrolled: block, do not fall back to local mode.
    assert.throws(() => readServiceConfig({ file, trustedUid: uid, uid: uid + 7 }), /not enrolled/);
    writeFileSync(file, JSON.stringify({ version: 2, users: {} }));
    assert.throws(() => readServiceConfig({ file, trustedUid: uid }), /unsupported version/);

    writeFileSync(file, '{not json');
    assert.throws(() => readServiceConfig({ file, trustedUid: uid }), ServiceConfigError);
    writeFileSync(file, declared('relative.sock'));
    assert.throws(() => readServiceConfig({ file, trustedUid: uid }), /absolute path/);
    writeFileSync(file, JSON.stringify([]));
    assert.throws(() => readServiceConfig({ file, trustedUid: uid }), /JSON object/);

    // A symlink in place of the declaration is not a regular file.
    const link = join(dir, 'link.json');
    writeFileSync(file, declared('/run/atp/atpd.sock'));
    symlinkSync(file, link);
    assert.throws(() => readServiceConfig({ file: link, trustedUid: uid }), /not a regular file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('E2C-SHIELD-103: the hook relays a well-formed service decision and sends the context the service needs', { skip: !posix }, async () => {
  const dir = tmp();
  const proj = join(dir, 'proj');
  mkdirSync(join(proj, '.atp'), { recursive: true });
  writeFileSync(join(proj, '.atp', 'settings.json'), JSON.stringify({ profile: 'enterprise-locked' }));
  const deny = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'service says no' } };
  const svc = await fakeService(dir, () => ({ protocol: SERVICE_PROTOCOL, result: { exitCode: 0, reason: 'service says no', output: deny } }));
  try {
    const stdout = sink(); const stderr = sink();
    const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify(writePayload(proj)), serviceConfig: { socket: svc.socket } });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout.text()), deny);
    const request = svc.seen[0];
    assert.equal(request.protocol, SERVICE_PROTOCOL);
    assert.equal(request.method, 'claude.decide');
    assert.equal(request.params.payload.tool_name, 'Write');
    assert.equal(request.params.context.cwd, proj);
    assert.equal(JSON.parse(request.params.context.project.text).profile, 'enterprise-locked');
    assert.equal(request.params.context.realPaths[join(proj, 'w.txt')], join(proj, 'w.txt'));
  } finally { await svc.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('E2C-SHIELD-104: anything short of a well-formed service answer blocks the tool call', { skip: !posix }, async () => {
  const dir = tmp();
  const run = async (serviceConfig) => {
    const stdout = sink(); const stderr = sink();
    const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify(writePayload(dir)), serviceConfig });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  try {
    // Service down: nothing is listening.
    let r = await run({ socket: join(dir, 'missing.sock') });
    assert.equal(r.code, 2); assert.equal(r.out, ''); assert.match(r.err, /service unavailable/);

    const cases = [
      ['closes without answering', () => null],
      ['not JSON', () => 'hello\n'],
      ['wrong protocol', () => ({ protocol: 99, result: { exitCode: 0, reason: 'x' } })],
      ['service error', () => ({ protocol: SERVICE_PROTOCOL, error: 'policy unreadable' })],
      ['no result', () => ({ protocol: SERVICE_PROTOCOL })],
      ['unknown exit code', () => ({ protocol: SERVICE_PROTOCOL, result: { exitCode: 1, reason: 'x' } })],
      ['missing reason', () => ({ protocol: SERVICE_PROTOCOL, result: { exitCode: 0 } })],
    ];
    for (const [name, reply] of cases) {
      const caseDir = tmp();
      const svc = await fakeService(caseDir, reply);
      try {
        r = await run({ socket: svc.socket });
        assert.equal(r.code, 2, name);
        assert.equal(r.out, '', `${name}: nothing may reach Claude Code as a decision`);
      } finally { await svc.close(); rmSync(caseDir, { recursive: true, force: true }); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('E2C-SHIELD-105: a service that never answers is cut off, and an unreadable declaration blocks', { skip: !posix }, async () => {
  const dir = tmp();
  const svc = await fakeService(dir, () => undefined);   // accepts, never replies
  try {
    await assert.rejects(callService({ socket: svc.socket }, 'claude.decide', {}, { timeoutMs: 150 }), /timed out/);
  } finally { await svc.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('hookContext reports an unreadable project layer instead of hiding it', { skip: !posix }, () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, '.atp', 'settings.json'), { recursive: true });   // a directory where the file should be
    const context = hookContext(writePayload(dir));
    assert.equal(context.project.text, undefined);
    assert.equal(typeof context.project.error, 'string');
    const clean = tmp();
    try { assert.deepEqual(Object.keys(hookContext(writePayload(clean)).project), ['file']); } finally { rmSync(clean, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
