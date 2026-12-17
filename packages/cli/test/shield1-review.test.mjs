// Tests added after the independent agent review of 2026-12-13, which found that
// two claims were held by the code but not pinned by any test: a change that made
// the hook fall back to local mode, and a change that attributed every request to
// one account, both passed the whole suite.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runClaudeHook } from '../src/hook.mjs';
import { callService, hookContext } from '../src/service/client.mjs';
import { readServiceConfig } from '../src/service/layout.mjs';
import { createIdentity } from '../src/identity.mjs';
import { startService } from '../src/service/server.mjs';

const sink = () => { const chunks = []; return { write: (c) => { chunks.push(String(c)); return true; }, text: () => chunks.join('') }; };
const posix = process.platform !== 'win32';

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return Promise.resolve().then(fn).finally(restore);
}

test('E2C-SHIELD-127: a hook whose account is not enrolled, or whose declaration cannot be trusted, blocks and never decides locally', { skip: !posix }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-rev-')));
  const userHome = join(root, 'user-atp');
  const proj = join(root, 'proj');
  mkdirSync(userHome, { recursive: true }); mkdirSync(proj, { recursive: true });
  // The guarded account's own settings would allow everything if the hook ever fell back to them.
  writeFileSync(join(userHome, 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));
  const file = join(root, 'service.json');
  const me = process.getuid();
  writeFileSync(file, JSON.stringify({ version: 1, users: { [String(me + 7)]: { name: 'other', socket: `/run/atp/u${me + 7}/atpd.sock` } } }), { mode: 0o644 });
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: proj, tool_use_id: 't1', session_id: 's1' };
  try {
    await withEnv({ ATP_HOME: userHome, CLAUDE_CONFIG_DIR: join(root, 'claude') }, async () => {
      const cases = {
        'not enrolled': () => readServiceConfig({ file, trustedUid: me, uid: me }),
        'declaration owned by someone else': () => readServiceConfig({ file, trustedUid: me + 1, uid: me + 7 }),
      };
      for (const [name, read] of Object.entries(cases)) {
        assert.throws(read, undefined, `${name}: the read itself refuses`);
        const stdout = sink(); const stderr = sink();
        const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify(payload), serviceConfig: read });
        assert.equal(code, 2, `${name}: blocked`);
        assert.equal(stdout.text(), '', `${name}: no decision is emitted`);
        assert.match(stderr.text(), /blocking/);
        assert.ok(!existsSync(join(userHome, 'audit.jsonl')), `${name}: nothing was decided or recorded in local mode`);
      }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('E2C-SHIELD-128: each record names the account whose socket the request arrived on, whatever the request says', { skip: !posix }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-rev-')));
  const serviceHome = join(root, 'service-home');
  const proj = join(root, 'proj');
  mkdirSync(serviceHome, { recursive: true }); mkdirSync(proj, { recursive: true });
  writeFileSync(join(serviceHome, 'settings.json'), JSON.stringify({ profile: 'safe-default' }));
  const a = join(root, 'a.sock'); const b = join(root, 'b.sock');
  try {
    await withEnv({ ATP_HOME: serviceHome, CLAUDE_CONFIG_DIR: join(root, 'claude') }, async () => {
      await createIdentity({}); // the service refuses to start without a signing identity
      const service = await startService({ sockets: [{ path: a, uid: 4101 }, { path: b, uid: 4102 }], socketMode: 0o600, log: () => {} });
      try {
        const ask = (socket, id) => {
          const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' }, cwd: proj, tool_use_id: id, session_id: 's', requester: 'uid:0', custody: 'forged' };
          // A caller cannot name itself: these extra fields must not reach the record.
          return callService({ socket }, 'claude.decide', { payload, context: hookContext(payload), requester: 'uid:0', requesterBasis: 'forged' });
        };
        await ask(a, 'from-a');
        await ask(b, 'from-b');
        await ask(a, 'from-a-again');
      } finally { await service.close(); }
      const entries = readFileSync(join(serviceHome, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(entries.map((e) => [e.toolUseId, e.requester, e.requesterBasis, e.custody]), [
        ['from-a', 'uid:4101', 'socket-permissions', 'service'],
        ['from-b', 'uid:4102', 'socket-permissions', 'service'],
        ['from-a-again', 'uid:4101', 'socket-permissions', 'service'],
      ]);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
