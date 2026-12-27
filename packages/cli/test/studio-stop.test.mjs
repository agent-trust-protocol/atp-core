// The stop from ATP Studio: SPEC-STUDIO-STOP.md. The real CLI runs against a small stand-in server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { handleRequest } from '../src/service/server.mjs';
import { STOPPED_REASON, STOP_TIMEOUT_MS, UNKNOWN_REASON, stopAgent, stopClaude, stopHermes } from '../src/studio-link.mjs';

const bin = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));

/** A Studio that answers whatever `studio.answer` says. */
async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'atp-stop-'));
  const run = (args, { input = '', token } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd: home, env: { PATH: process.env.PATH, ATP_HOME: home, NO_COLOR: '1', ...(token ? { ATP_STUDIO_TOKEN: token } : {}) } });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (status) => resolve({ status, out, err }));
    child.stdin.end(input);
  });
  await run(['identity', 'create']);
  const { did } = JSON.parse((await run(['identity', 'show', '--json'])).out);
  const studio = { asked: [], answer: (res) => res.end(JSON.stringify({ did, stopped: false })) };
  const server = createServer((req, res) => { studio.asked.push({ url: req.url, token: req.headers.authorization }); studio.answer(res); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const to = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(home, { recursive: true, force: true }); });
  const hook = (tool, input = {}, extra = {}) => run(['guard', 'hook', 'claude-code'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: home, ...extra }) });
  // The strictest-looking default denies Bash anyway; this profile lets it through, so only the stop can refuse it.
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ profile: 'safe-default', tools: { Bash: 'session' } }));
  const last = () => JSON.parse(readFileSync(join(home, 'audit.jsonl'), 'utf8').trim().split('\n').at(-1));
  const stopped = (value) => { studio.answer = (res) => res.end(JSON.stringify({ did, stopped: value })); };
  return { home, did, run, hook, last, studio, stopped, server, to, connect: () => run(['studio', 'connect', '--to', to], { token: 'secret-token' }) };
}

test('STOP-01: with no connection the guard asks nobody and decides as before', async (t) => {
  const f = await fixture(t);
  f.stopped(true);
  assert.equal((await f.hook('Bash')).status, 0);
  assert.equal(f.studio.asked.length, 0);
});

test('STOP-02: stop refuses the next action of every kind, is recorded, and lets go again', async (t) => {
  const f = await fixture(t);
  const connected = await f.connect();
  assert.equal(connected.status, 0, connected.err);
  assert.equal((await f.hook('Bash')).status, 0);
  f.stopped(true);
  for (const tool of ['Bash', 'Read', 'TodoWrite']) {
    const refused = await f.hook(tool);
    assert.equal(refused.status, 2);
    assert.match(refused.err, /stopped from ATP Studio/);
    assert.equal(refused.out, '');
    assert.equal(f.last().decision, 'deny');
    assert.equal(f.last().reason, STOPPED_REASON);
  }
  assert.equal((await f.run(['studio', 'status'])).status, 1);
  f.stopped(false);
  assert.equal((await f.hook('Bash')).status, 0);
  assert.equal((await f.run(['audit', 'verify'])).status, 0);
  assert.ok(f.studio.asked.every((a) => a.url === '/v1/runtime/stop' && a.token === 'Bearer secret-token'));
});

test('STOP-03: without a clear answer only reading goes on', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const bad = {
    'revoked token': (res) => { res.statusCode = 401; res.end('{}'); },
    'server error': (res) => { res.statusCode = 500; res.end('{"stopped":false}'); },
    'not JSON': (res) => res.end('<html>'),
    'another identity': (res) => res.end(JSON.stringify({ did: 'did:atp:other', stopped: false })),
    'no verdict': (res) => res.end(JSON.stringify({ did: f.did })),
    'a word for a verdict': (res) => res.end(JSON.stringify({ did: f.did, stopped: 'false' })),
    redirect: (res) => { res.writeHead(302, { location: `${f.to}/elsewhere` }); res.end(); },
    'connection cut': (res) => res.destroy(),
  };
  for (const [name, answer] of Object.entries(bad)) {
    f.studio.answer = answer;
    const risky = await f.hook('Bash');
    assert.equal(risky.status, 2, name);
    assert.match(risky.err, /did not confirm/, name);
    assert.equal((await f.hook('Read', { file_path: join(f.home, '..', 'x') })).status, 0, name);
  }
  assert.ok(!f.studio.asked.some((a) => a.url === '/elsewhere'));
});

test('STOP-04: a Studio that never answers is given up on well before the hook limit', async (t) => {
  const f = await fixture(t);
  await f.connect();
  f.studio.answer = () => {};
  const start = Date.now();
  assert.equal((await f.hook('Bash')).status, 2);
  assert.ok(Date.now() - start < 8000);
  assert.ok(STOP_TIMEOUT_MS < 5000);
});

test('STOP-05: a damaged connection file refuses rather than counting as none', async (t) => {
  const f = await fixture(t);
  await f.connect();
  for (const text of ['', '{}', '[]', 'null', '{"origin":"http://example.com","token":"t","did":"d"}']) {
    writeFileSync(join(f.home, 'studio.json'), text);
    assert.equal((await f.hook('Bash')).status, 2, text);
  }
});

test('STOP-06: connecting checks the token, keeps it private, and disconnecting undoes it', async (t) => {
  const f = await fixture(t);
  assert.notEqual((await f.run(['studio', 'connect', '--to', f.to])).status, 0);
  assert.notEqual((await f.run(['studio', 'connect', '--to', 'http://studio.example.com'], { token: 'x' })).status, 0);
  f.studio.answer = (res) => res.end(JSON.stringify({ did: 'did:atp:other', stopped: false }));
  const wrong = await f.connect();
  assert.notEqual(wrong.status, 0);
  assert.match(`${wrong.out}${wrong.err}`, /this machine signs as/);
  assert.equal(existsSync(join(f.home, 'studio.json')), false);
  f.stopped(false);
  const connected = await f.connect();
  assert.ok(!`${connected.out}${connected.err}`.includes('secret-token'));
  if (process.platform !== 'win32') assert.equal(statSync(join(f.home, 'studio.json')).mode & 0o777, 0o600);
  assert.equal((await f.run(['studio', 'disconnect'])).status, 0);
  f.stopped(true);
  assert.equal((await f.hook('Bash')).status, 0);
});

test('STOP-07: a stop only tightens, and a call already refused asks nobody', async () => {
  const never = async () => { throw new Error('asked'); };
  const deny = { decision: 'deny', reason: 'r', exitCode: 0, directive: { action: 'block' } };
  const read = { hook_event_name: 'PreToolUse', tool_name: 'Read' };
  assert.equal(await stopClaude(read, deny, never), deny);
  assert.equal(await stopHermes(deny, never), deny);
  assert.equal(await stopAgent(deny, never), deny);
  const ask = { decision: 'require_approval', reason: 'r', exitCode: 0, output: {} };
  const running = async () => 'running';
  assert.equal(await stopClaude(read, ask, running), ask);
  assert.equal((await stopClaude(read, ask, async () => 'stopped')).exitCode, 2);
  assert.equal((await stopHermes({ decision: 'allow', directive: {}, exitCode: 0 }, async () => 'unknown')).directive.message, UNKNOWN_REASON);
  assert.equal((await stopAgent({ decision: 'allow', reason: 'r', exitCode: 0 }, async () => 'stopped')).exitCode, 2);
  // Settings may call a tool "session"; only ATP's own table decides what counts as reading.
  for (const payload of [{ hook_event_name: 'PreToolUse', tool_name: 'mcp__x__y' }, { hook_event_name: 'PreSkillShellCommand', tool_name: 'Read' }, { hook_event_name: 'PreToolUse', tool_name: 'constructor' }]) {
    assert.equal((await stopClaude(payload, { decision: 'allow', exitCode: 0 }, async () => 'unknown')).decision, 'deny');
  }
});

test('STOP-08: the ATP service asks too, with its own connection', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const before = process.env.ATP_HOME;
  process.env.ATP_HOME = f.home;
  t.after(() => { if (before === undefined) delete process.env.ATP_HOME; else process.env.ATP_HOME = before; });
  const ask = () => handleRequest({ protocol: 1, method: 'claude.decide', params: {
    payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} },
    context: { cwd: '/tmp', home: '/home/x', atpHome: '/home/x/.atp', claudeConfigDir: '/home/x/.claude', realPaths: {}, project: { file: '/tmp/.atp/settings.json' } },
  } }, f.home);
  const first = await ask();
  assert.equal(first.result?.exitCode, 0, JSON.stringify(first));
  f.stopped(true);
  assert.equal((await ask()).result.exitCode, 2);
});

test('STOP-09: an agent of your own and Hermes are stopped as well', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const id = join(f.home, 'identity.json');
  if (process.platform !== 'win32') chmodSync(id, 0o600);
  const agent = () => f.run(['guard', 'hook', 'agent', '--identity', id], { input: JSON.stringify({ actionType: 'filesystem' }) });
  assert.equal((await agent()).status, 0);
  f.stopped(true);
  const refused = await agent();
  assert.equal(refused.status, 2);
  assert.match(refused.out, /stopped from ATP Studio/);
  await f.run(['guard', 'install', 'hermes', '--profile', 'safe-default', '--read', f.home]);
  const hermes = await f.run(['guard', 'hook', 'hermes'], { input: JSON.stringify({ hook_event_name: 'pre_tool_call', tool_name: 'read_file', tool_input: { path: join(f.home, 'x') }, cwd: f.home }) });
  assert.equal(hermes.status, 2);
  assert.equal(JSON.parse(hermes.out).action, 'block');
});
