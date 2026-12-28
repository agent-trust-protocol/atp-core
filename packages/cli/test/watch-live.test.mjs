// The live Agent Watch page: what it reads from the trail, what it says about
// each decision, and how the page behaves.
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { BUILTIN_PROFILES } from 'atp-profiles';
import { recordDecision } from '../src/audit.mjs';
import { runCommand } from '../src/commands.mjs';
import { decideAgent } from '../src/guard-agent.mjs';
import { decideClaude } from '../src/guard-claude.mjs';
import { liveFeed } from '../src/watch.mjs';
import { followTrail, recentEvents, watchEvent } from '../src/watch-events.mjs';
import { pageFrom } from './helpers/mini-dom.mjs';

const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const words = (() => {
  const context = vm.createContext({});
  context.self = context;
  vm.runInContext(source('../src/watch/words.js'), context);
  return context.AtpWords;
})();

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'atp-watch-'));
  const before = process.env.ATP_HOME;
  process.env.ATP_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.ATP_HOME; else process.env.ATP_HOME = before; rmSync(home, { recursive: true, force: true }); });
  return join(home, 'audit.jsonl');
}
const decision = (n, more = {}) => ({ kind: 'decision', source: 'agent', name: `action ${n}`, actionType: 'shell', decision: 'deny', reason: 'control_blocked', profile: 'safe-default', ts: new Date(2026, 0, 15, 10, 0, n).toISOString(), hash: `${String(n).padStart(16, '0')}${'f'.repeat(48)}`, ...more });
const line = (record) => `${JSON.stringify(record)}\n`;

// ---- Reading the trail -----------------------------------------------------

test('the trail is followed without reading it again, and later reports reach their decision', (t) => {
  const file = temporaryHome(t);
  const follower = followTrail({ blockBytes: 64 }); // small blocks, so records span them
  const noon = new Date(2026, 0, 15, 12).getTime();
  assert.deepEqual(follower.read(noon), { events: [], dropped: false, reports: [], today: { allow: 0, require_approval: 0, deny: 0 }, trail: { total: 0, unsigned: 0 } });

  writeFileSync(file, [
    decision(1, { ts: new Date(2026, 0, 14, 23, 59).toISOString() }),
    decision(2, { source: 'claude-code', tool: 'Read', name: undefined, decision: 'allow', toolUseId: 'use-1', sig: 'x' }),
    { kind: 'outcome', toolUseId: 'use-1', outcome: 'succeeded', sig: 'x' },
    decision(3, { decision: 'require_approval', sig: '' }),
  ].map(line).join(''));
  let now = follower.read(noon);
  assert.deepEqual(now.trail, { total: 4, unsigned: 2 });
  assert.deepEqual(now.today, { allow: 1, require_approval: 1, deny: 0 }, 'yesterday is not counted');
  assert.deepEqual(now.events.map((e) => [e.signed, e.outcome]), [[false, null], [true, 'succeeded'], [false, null]]);
  assert.ok(!('toolUseId' in now.events[1]) && !('sig' in now.events[1]), 'only display fields leave the trail');

  // A record still being written is left for the next read. An unreadable line counts as a record but shows nothing.
  const next = line(decision(4, { toolUseId: 'use-2', decision: 'allow' }));
  appendFileSync(file, `not json\n${next.slice(0, 40)}`);
  assert.deepEqual(follower.read(noon).trail, { total: 5, unsigned: 3 });
  appendFileSync(file, next.slice(40) + line({ kind: 'undelivered', toolUseId: 'use-2' }) + line({ kind: 'outcome', toolUseId: 'use-1', outcome: 'made up' }));
  now = follower.read(noon);
  assert.deepEqual(now.trail, { total: 8, unsigned: 6 });
  assert.equal(now.events.at(-1).outcome, 'undelivered');
  assert.equal(now.events[1].outcome, 'succeeded', 'an unknown outcome changes nothing');

  // A cut trail is read again from the start.
  writeFileSync(file, line(decision(9)));
  assert.deepEqual(follower.read(noon).events.map((e) => e.action), ['action 9']);
  assert.deepEqual(follower.read(noon).trail, { total: 1, unsigned: 1 });
  assert.deepEqual(recentEvents({ file }).map((e) => e.action), ['action 9']);
});

test('the feed gives the latest 50, then older ones on request', async (t) => {
  const file = temporaryHome(t);
  writeFileSync(file, Array.from({ length: 120 }, (_, i) => line(decision(i))).join(''));
  const feed = liveFeed({ serviceConfig: () => null, now: () => new Date(2026, 0, 15, 12).getTime() });
  const latest = await feed.events();
  assert.equal(latest.source, file);
  assert.deepEqual([latest.events.length, latest.events[0].action, latest.more, latest.today.deny, latest.trail.total], [50, 'action 70', true, 120, 120]);
  const older = await feed.older(latest.events[0].id);
  assert.deepEqual([older.events.length, older.events[0].action, older.events.at(-1).action, older.more], [50, 'action 20', 'action 69', true]);
  assert.deepEqual((await feed.older(older.events[0].id)).more, false);
  assert.deepEqual(await feed.older('unknown'), { events: [], more: false, limited: false });

  // A report on a decision that has left the newest 50 still reaches the page.
  writeFileSync(file, line(decision(500, { toolUseId: 'slow', decision: 'allow' })) + Array.from({ length: 60 }, (_, i) => line(decision(i))).join('') + line({ kind: 'outcome', toolUseId: 'slow', outcome: 'succeeded' }));
  assert.deepEqual((await feed.events()).reports, [{ id: '0000000000000500', outcome: 'succeeded' }]);

  // Where the page can go no further back than it keeps, it is told so.
  const short = liveFeed({ serviceConfig: () => null, trail: followTrail({ keep: 55 }) });
  assert.deepEqual([(await short.events()).more, (await short.older('0000000000000010')).limited], [true, true]);
});

test('a record emptied before the page opened is not a first visit', async (t) => {
  const file = temporaryHome(t);
  const open = () => liveFeed({ serviceConfig: () => null }).events();
  assert.deepEqual((await open()).trail, { total: 0, unsigned: 0 });
  for (let i = 0; i < 3; i += 1) await recordDecision({ kind: 'decision', source: 'agent', name: `n${i}`, decision: 'allow' });
  assert.deepEqual((await open()).trail, { total: 3, unsigned: 3 });
  const kept = readFileSync(file, 'utf8').split('\n')[0];
  writeFileSync(file, `${kept}\n`);
  assert.deepEqual((await open()).trail, { total: 1, unsigned: 1, expected: 3 });
  rmSync(file);
  const emptied = await open();
  assert.deepEqual(emptied.trail, { total: 0, unsigned: 0, expected: 3 });
  const page = await openPage({ body: emptied });
  assert.equal(page.text('healthLine'), 'Records are missing');
  assert.match(page.text('healthSub'), /counts 3 records, and there are 0 now/);
  assert.deepEqual([page.$('check').hidden, page.$('firstVisit').hidden], [false, true]);
});

test('checking runs the real verification, and a change during a check is not called a fault', async (t) => {
  const file = temporaryHome(t);
  const feed = liveFeed({ serviceConfig: () => null });
  for (let i = 0; i < 3; i += 1) await recordDecision({ kind: 'decision', source: 'agent', name: `n${i}`, decision: 'deny' });
  const good = await feed.check();
  assert.deepEqual([good.ok, good.total, good.unsigned, good.problems], [true, 3, 3, []]);
  writeFileSync(file, readFileSync(file, 'utf8').replace('"name":"n1"', '"name":"n8"'));
  const bad = await feed.check();
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0], /line 2: content does not match its hash/);
  assert.ok(bad.problemCount >= 1);

  let runs = 0;
  const verdict = (ok) => ({ ok, entries: 1, unsigned: 1, problems: ok ? [] : ['the end receipt is 2 records behind the trail'] });
  const busy = liveFeed({ serviceConfig: () => null, verify: async () => { runs += 1; if (runs < 2) appendFileSync(file, '\n'); return verdict(runs >= 2); } });
  const [one, two] = await Promise.all([busy.check(), busy.check()]);
  assert.equal(one, two, 'two tabs share one check');
  assert.deepEqual([one.ok, runs], [true, 2]);
  const never = liveFeed({ serviceConfig: () => null, verify: async () => { appendFileSync(file, '\n'); return verdict(false); } });
  assert.match((await never.check()).error, /kept changing/);
});

test('with ATP Shield, the page gets this account\'s decisions and no claim about the record', async () => {
  const event = (i, times) => ({ id: `r${i}`, time: times[`r${i}`] ?? new Date(2026, 0, 15, 9, i % 60).toISOString(), decision: 'allow' });
  const limits = [];
  const feed = (count, times = {}) => liveFeed({ serviceConfig: () => ({}), now: () => new Date(2026, 0, 15, 12).getTime(), call: async (_, method, { limit }) => { limits.push([method, limit]); return { result: { events: Array.from({ length: count }, (_, i) => event(i, times)).slice(-limit) } }; } });
  const few = await feed(3).events();
  assert.deepEqual([few.custody, few.more, few.today, few.trail], ['service', false, { allow: 3, require_approval: 0, deny: 0, partial: true }, undefined]);
  const many = await feed(55).events();
  assert.deepEqual([many.events.length, many.more, many.today.allow, many.today.partial], [50, true, 55, true]);
  assert.equal((await feed(3, { r0: new Date(2026, 0, 14, 23).toISOString() }).events()).today.partial, false, 'an answer that reaches yesterday covers today');
  assert.equal((await feed(250).older('r60')).limited, true);
  const older = await feed(55).older('r5');
  assert.deepEqual([older.events.map((e) => e.id), older.limited], [['r0', 'r1', 'r2', 'r3', 'r4'], true]);
  assert.match((await feed(1).check()).error, /cannot read it/);
  assert.deepEqual([...new Set(limits.map(String))], ['audit.recent,200']);
  const down = await liveFeed({ serviceConfig: () => ({}), call: async () => { throw new Error('ECONNREFUSED'); } }).events();
  assert.match(down.error, /ATP Shield unavailable/);
});

// ---- Plain words -----------------------------------------------------------

/** The codes a file gives as reasons: quoted snake_case text in the given places. */
const codesIn = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1]);

test('every reason a guard can record has plain words', () => {
  const profiles = readFileSync(join(dirname(fileURLToPath(import.meta.resolve('atp-profiles'))), 'evaluate.js'), 'utf8');
  const claude = source('../src/guard-claude.mjs');
  const codes = new Set([
    ...codesIn(profiles, /result\([^)]*'([a-z]+(?:_[a-z]+)+)'\)/g),
    ...codesIn(claude, /return '([a-z]+(?:_[a-z]+)+)'/g),
    ...codesIn(claude, /reason: '([a-z]+(?:_[a-z]+)+)'/g),
    ...codesIn(source('../src/destinations.mjs'), /return '(destination_[a-z_]+)'/g),
    'allowed_by_profile', 'filesystem_read_not_permitted', 'filesystem_write_not_permitted', 'approval_unavailable_in_auto_mode', 'destination_not_listed: docs.example.com',
  ]);
  for (const expected of ['control_blocked', 'state_restricted', 'state_approval_required', 'unknown_action_type', 'unknown_profile', 'trust_requirement_unmet', 'protected_path_atp_home', 'destination_unclear', 'session_tool']) assert.ok(codes.has(expected), `the search still finds ${expected}`);
  for (const code of codes) {
    const say = words.explain({ source: 'claude-code', action: 'Read', category: 'filesystem', decision: 'deny', reason: `ATP profile safe-default: Read → filesystem is deny (${code})` });
    assert.ok(say.known, `words.js has no plain words for ${code}`);
    assert.doesNotMatch(`${say.headline} ${say.why} ${say.ran} ${say.next}`, /_|undefined|null/, code);
  }
});

test('a stop from ATP Studio, and no answer from it, are said in plain words', async () => {
  const { STOPPED_REASON, UNKNOWN_REASON } = await import('../src/studio-link.mjs');
  for (const source of ['claude-code', 'agent', 'hermes']) {
    const stopped = words.explain({ source, action: 'Bash', category: 'shell', decision: 'deny', enforcement: 'blocked', reason: STOPPED_REASON });
    assert.ok(stopped.known, source);
    assert.match(stopped.why, /stopped this machine from ATP Studio/);
    assert.match(stopped.next, /let this machine continue/);
    assert.equal(stopped.command, null, 'a policy command would not help');
    const unknown = words.explain({ source, action: 'Bash', category: 'shell', decision: 'deny', enforcement: 'blocked', reason: UNKNOWN_REASON });
    assert.ok(unknown.known, source);
    assert.match(unknown.why, /couldn't reach ATP Studio/);
    assert.equal(unknown.command, 'atp studio status');
  }
});

test('what the guards decide is explained by what really happened to it', () => {
  const settings = { profile: 'safe-default', state: 'executing', tools: {}, destinations: {}, project: null };
  const agent = (actionType, state) => { const r = decideAgent({ actionType, state }, settings); return words.explain({ source: 'agent', action: 'x', category: actionType, decision: r.decision, enforcement: r.decision === 'allow' ? 'allowed' : 'blocked', reason: r.reason }); };
  const claude = (tool, input = {}, permission_mode = 'default', more = {}) => { const r = decideClaude({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, permission_mode, cwd: tmpdir() }, settings); return words.explain({ source: 'claude-code', action: tool, category: r.category, decision: r.decision, enforcement: r.enforcement, reason: r.reason, ...more }); };

  // Your own agent has no one to ask, so it was told to stop. Claude Code asks you: that was not blocked.
  const own = agent('shell');
  assert.equal(own.kind, 'hold');
  assert.match(own.headline, /your agent had no way to ask you\. ATP told it to stop/);
  assert.equal(own.command, 'atp profile check shell');
  const asked = claude('Bash', { command: 'ls' });
  assert.equal(asked.kind, 'hold');
  assert.match(asked.headline, /Claude Code was told to ask you/);
  assert.match(asked.next, /answer it in Claude Code/);
  assert.equal(claude('Bash', {}, 'default', { outcome: 'succeeded' }).next, null, 'nothing is left to answer');
  assert.match(claude('Bash', {}, 'auto').why, /in auto mode, where it might not ask you/);
  assert.match(claude('WebFetch', { url: 'https://docs.example.com/a' }).why, /docs\.example\.com isn't on your allowed list/);

  // Allowed is never said to be done, or safe.
  for (const say of [agent('filesystem'), claude('Read', { file_path: join(tmpdir(), 'a') })]) {
    assert.equal(say.headline, 'ATP had no objection.');
    assert.match(say.ran, /^(Not known|No report yet)/);
  }
  assert.match(claude('Read', {}, 'default', { outcome: 'undelivered' }).ran, /never reached Claude Code/);
  assert.match(agent('filesystem', 'completed').why, /at this stage/);
  for (const profile of Object.keys(BUILTIN_PROFILES)) for (const type of ['shell', 'filesystem', 'network', 'credentials', 'messaging', 'made-up']) {
    const r = decideAgent({ actionType: type }, { ...settings, profile });
    assert.ok(words.explain({ source: 'agent', action: 'x', category: type, decision: r.decision, reason: r.reason }).known, `${profile} ${type}: ${r.reason}`);
  }

  // Unknown text is not explained away, and odd text never becomes a command.
  const odd = words.explain({ source: 'agent', action: 'x', category: 'x; rm -rf ~', decision: 'deny', reason: 'brand_new_code' });
  assert.equal(odd.known, false);
  assert.match(odd.why, /no plain words for yet/);
  assert.equal(odd.command, null);
  for (const [reason, plain] of [
    ['ATP: terminal requires approval under profile safe-default; approval escalation is disabled', /isn't set up to ask you/],
    ['ATP: x is not mapped to an ATP action', /no rule for this Hermes tool/],
    ['ATP: write_file path is outside the configured write scope', /outside the folders/],
  ]) assert.match(words.explain({ source: 'hermes', action: 'terminal', category: null, decision: 'deny', enforcement: 'blocked', reason }).why, plain);
});

// ---- The page --------------------------------------------------------------

async function openPage({ body, reduce = true, narrow = false }) {
  const document = pageFrom(source('../src/watch/live.html'));
  const timers = [];
  const state = { body, answers: {}, fetched: [] };
  const context = vm.createContext({
    document, console, Date, Promise, Set, Map,
    navigator: { clipboard: { writeText: async () => {} } },
    matchMedia: (query) => ({ matches: /reduce/.test(query) ? reduce : narrow, addEventListener() {} }),
    setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; },
    fetch: async (path) => {
      state.fetched.push(path);
      const answer = path === './events.json' ? state.body : state.answers[path];
      if (answer instanceof Error) throw answer;
      return { ok: true, json: async () => JSON.parse(JSON.stringify(answer)) };
    },
  });
  context.self = context;
  for (const file of ['words.js', 'live.js']) vm.runInContext(source(`../src/watch/${file}`), context);
  const settled = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  // Everything due, including the scene's short pauses; the 1.5 s poll runs once.
  const poll = async () => { for (let i = 0; i < 4; i += 1) { const due = timers.splice(0); for (const [fn, ms] of due) if (i === 0 || ms < 1500) fn(); else timers.push([fn, ms]); await settled(); } };
  await settled();
  const $ = (id) => document.getElementById(id);
  return { document, state, poll, settled, $, text: (id) => $(id).textContent, rows: () => $('events').querySelectorAll('.row') };
}
const today = (minute) => { const d = new Date(); d.setHours(0, minute, 0, 0); return d.toISOString(); };
const event = (id, more = {}) => ({ id, time: today(1), source: 'agent', agent: 'did:atp:localhost:my-agent:e1_x:pq1_y', agentName: 'my-agent', action: `do ${id}`, category: 'filesystem', decision: 'allow', enforcement: 'allowed', reason: 'allowed_by_profile', profile: 'safe-default', custody: 'local', signed: true, outcome: null, ...more });
const HOLD = { decision: 'require_approval', enforcement: 'blocked', category: 'shell', reason: 'control_blocked; approval required and this hook has no one to ask, so the action is blocked' };
const DENY = { decision: 'deny', enforcement: 'blocked', category: 'payments', reason: 'unknown_action_type' };
const feedBody = (events, more = {}) => ({ source: '/home/dev/.atp/audit.jsonl', custody: 'local', events, more: false, today: { allow: 0, require_approval: 0, deny: 0 }, trail: { total: events.length, unsigned: 0 }, ...more });

test('a first visit says nothing is protected yet, then follows the first decision', async () => {
  const page = await openPage({ body: feedBody([]) });
  assert.equal(page.$('nothing').hidden, false);
  assert.match(page.text('nothing'), /doesn't mean your agents are protected/);
  assert.equal(page.text('healthLine'), 'Nothing recorded yet');
  assert.equal(page.$('check').hidden, true);
  page.state.body = feedBody([event('a')], { today: { allow: 1, require_approval: 0, deny: 0 } });
  await page.poll();
  assert.equal(page.$('nothing').hidden, true);
  assert.equal(page.text('outcomeText'), 'Allowed');
  assert.equal(page.text('nAllow'), '1');
  assert.equal(page.$('gate').dataset.state, 'allow');
  assert.equal(page.text('source'), 'The record: /home/dev/.atp/audit.jsonl');
});

test('needs approval has its own scene, words and shape, apart from denied', async () => {
  const page = await openPage({ reduce: false, body: feedBody([event('a')]) });
  assert.equal(page.document.animations.length, 0, 'what was already there is not replayed');
  page.state.body.events.push(event('b', { action: 'rm -rf build', ...HOLD }));
  await page.poll();
  assert.ok(page.document.animations.length > 0);
  assert.equal(page.$('gate').dataset.state, 'hold');
  assert.ok(page.$('packet').classList.contains('waiting'), 'the request waits at the gate');
  assert.equal(page.$('outcomeIcon').getAttribute('href'), '#i-hold');
  assert.equal(page.text('outcomeText'), 'Needs approval');
  assert.match(page.text('cannot'), /can't approve or run anything/);
  assert.ok(!page.document.querySelectorAll('button').some((b) => /approve|allow this/i.test(b.textContent)), 'no control offers to approve');
  page.state.body.events.push(event('c', DENY));
  await page.poll();
  assert.equal(page.$('gate').dataset.state, 'deny');
  assert.ok(!page.$('packet').classList.contains('waiting'));
  assert.ok(page.document.animations.some((a) => a.frames.some((f) => String(f.transform).startsWith('translateX('))), 'the gate shakes');

  const still = await openPage({ reduce: true, body: feedBody([event('a')]) });
  still.state.body.events.push(event('b', HOLD));
  await still.poll();
  assert.equal(still.document.animations.length, 0, 'reduced motion moves nothing');
  assert.equal(still.$('gate').dataset.state, 'hold');
});

test('reading an older decision is not interrupted by a new one', async () => {
  const page = await openPage({ body: feedBody([event('a'), event('b')]) });
  await page.rows()[1].click();
  assert.equal(page.text('action'), 'do a');
  page.state.body.events.push(event('c', HOLD));
  await page.poll();
  assert.equal(page.text('action'), 'do a');
  assert.equal(page.text('newest'), 'Show 1 new decision');
  assert.match(page.text('announce'), /Needs approval: do c, my-agent/);
  await page.$('newest').click();
  await page.poll();
  assert.equal(page.text('action'), 'do c');
  assert.equal(page.$('newest').hidden, true);
  // What the runtime reports later replaces "not known yet".
  page.state.body.events.push(event('d', { source: 'claude-code', agentName: 'Claude Code', action: 'Read', enforcement: 'deferred_to_runtime' }));
  await page.poll();
  assert.match(page.text('ran'), /^No report yet/);
  page.state.body.events.at(-1).outcome = 'failed';
  await page.poll();
  assert.match(page.text('ran'), /reported that it failed/);
  // Its last word can come after it has left the newest 50.
  page.state.body.events = [event('c', HOLD), event('e')];
  await page.poll();
  await page.rows()[1].click();
  page.state.body.reports = [{ id: 'd', outcome: 'succeeded' }, { id: 'gone', outcome: 'failed' }];
  await page.poll();
  assert.equal(page.text('action'), 'Read a file');
  assert.match(page.text('ran'), /reported that it finished/);
});

test('the list filters, loads older decisions and moves with the arrow keys', async () => {
  const events = Array.from({ length: 25 }, (_, i) => event(`n${i}`, { time: today(i), ...(i % 5 === 0 ? { ...DENY, agentName: 'other' } : {}) }));
  const page = await openPage({ body: feedBody(events, { more: true }) });
  assert.equal(page.rows().length, 20);
  assert.equal(page.text('f-deny'), 'Denied 5+', 'a count of part of the trail says so');
  await page.$('older').click();
  assert.equal(page.rows().length, 25);
  assert.equal(page.document.activeElement, page.rows()[20], 'focus moves to the first older row');
  page.state.answers['./older.json?before=n0'] = { events: [event('older', { time: null })], more: false, limited: true };
  await page.$('older').click();
  await page.settled();
  assert.equal(page.rows().length, 26);
  assert.equal(page.$('events').querySelectorAll('h3').at(-1).textContent, 'No time recorded');
  assert.equal(page.$('older').hidden, true);
  assert.equal(page.$('limit').hidden, false, 'the end of what the page can show is not passed off as the start of the record');
  assert.match(page.text('limit'), /Older decisions may exist/);
  assert.equal(page.text('f-all'), 'All 26');

  page.rows()[0].focus();
  const key = (name) => page.$('events').dispatch('keydown', { key: name });
  await key('ArrowDown');
  assert.equal(page.document.activeElement, page.rows()[1]);
  await key('End');
  assert.equal(page.document.activeElement, page.rows().at(-1));
  assert.equal(page.rows().filter((r) => r.tabIndex === 0).length, 1, 'the list is one tab stop');

  await page.$('f-deny').click();
  assert.equal(page.rows().length, 5);
  page.$('who-filter').value = 'my-agent';
  await page.$('who-filter').dispatch('change');
  assert.equal(page.text('none'), 'No decisions match these filters.');
  page.state.body = { ...page.state.body, events: [...events.slice(1), event('new')] };
  await page.poll();
  assert.match(page.text('hiddenNew'), /1 new decision hidden by your filters/);

  // More than one answer can hold arrived at once: the list starts again and older ones can be loaded.
  await page.$('f-all').click();
  page.state.body = feedBody([event('x1'), event('x2')], { more: true });
  await page.poll();
  assert.equal(page.text('f-all'), 'All 2+');
});

test('the record is called checked only after a check, and only as far as it went', async () => {
  const page = await openPage({ body: feedBody([event('a', { signed: false }), event('b')], { trail: { total: 3, unsigned: 1 } }) });
  assert.equal(page.text('healthLine'), 'Not checked yet');
  assert.match(page.text('healthSub'), /3 records.* 1 record has no signature/);
  assert.match(page.text('techList'), /Carries one, not checked yet/);
  page.state.answers['./check.json'] = { at: new Date().toISOString(), ok: true, total: 3, unsigned: 1, problems: [], problemCount: 0 };
  await page.$('check').click();
  assert.equal(page.text('healthLine'), 'No changes found');
  assert.match(page.text('techList'), /check found no changes/);
  page.state.body.events.push(event('c'));
  page.state.body.trail.total = 4;
  await page.poll();
  assert.match(page.text('healthSub'), /1 newer record not checked yet/);
  assert.match(page.text('techList'), /Carries one, not checked yet/, 'a later record is not covered');
  page.state.body.trail.total = 2;
  await page.poll();
  assert.equal(page.text('healthLine'), 'Your record got smaller');
  page.state.body.trail.total = 0;
  await page.poll();
  assert.equal(page.text('healthLine'), 'Your record got smaller', 'an emptied record is not a first visit');
  assert.match(page.text('healthSub'), /had 4 records earlier and has 0 now/);
  page.state.body.trail.total = 4;
  await page.poll();
  page.state.answers['./check.json'] = { at: new Date().toISOString(), ok: false, total: 2, unsigned: 1, problems: ['line 2: invalid signature'], problemCount: 7 };
  await page.$('check').click();
  assert.equal(page.text('healthLine'), '7 problems found');
  assert.match(page.text('healthSub'), /Line 2: invalid signature\. Don't rely on this record/);
  page.state.answers['./check.json'] = { at: new Date().toISOString(), ok: true, total: 2, unsigned: 2, problems: [], problemCount: 0 };
  await page.$('check').click();
  assert.equal(page.text('healthLine'), 'Not signed', 'an unsigned record is never called unchanged');
  page.state.answers['./check.json'] = { error: 'the record kept changing during the check' };
  await page.$('check').click();
  assert.equal(page.text('healthLine'), "The check didn't finish");

  const shield = await openPage({ body: { source: 'ATP Shield', custody: 'service', events: [event('a', { custody: 'service' })], more: true, today: { allow: 1, require_approval: 0, deny: 0, partial: true } } });
  assert.equal(shield.text('healthLine'), 'Kept by ATP Shield');
  assert.equal(shield.$('check').hidden, true);
  assert.equal(shield.text('todayTitle'), 'Today, latest decisions only');
});

test('lost contact is said plainly, and a record that cannot be read keeps the last numbers', async () => {
  const page = await openPage({ body: feedBody([event('a')], { today: { allow: 1, require_approval: 0, deny: 0 } }) });
  const good = page.state.body;
  page.state.body = { source: 'x', events: [], error: 'could not read the audit trail (EACCES)' };
  await page.poll();
  assert.equal(page.$('lost').hidden, false);
  assert.match(page.text('lostText'), /EACCES/);
  assert.equal(page.text('nAllow'), '1');
  page.state.body = new Error('connection refused');
  await page.poll();
  assert.equal(page.text('badgeText'), 'Lost contact');
  assert.match(page.text('sceneTitle'), /^LAST KNOWN/);
  assert.match(page.text('todayTitle'), /^Today, as of /);
  assert.match(page.text('lostText'), /doesn't turn any checks off/);
  assert.equal(page.$('check').disabled, true);
  page.state.body = good;
  await page.poll();
  assert.equal(page.text('badgeText'), 'Live', 'polling carries on');
  assert.equal(page.$('lost').hidden, true);
});

test('a recorded name cannot move the cursor or fake a line in the terminal', async (t) => {
  temporaryHome(t);
  await recordDecision({ kind: 'decision', source: 'agent', name: 'x\u001b[2K\u001b[1A\nchain intact', actionType: 'shell', decision: 'deny', profile: 'safe-default' });
  const { text } = await runCommand(['audit']);
  assert.equal(text.split('\n').length, 1);
  assert.ok(text.includes('x[U+001B][2K[U+001B][1A[U+000A]chain intact'));
});

test('a name cannot hide or reorder what a person reads, or pass as a known runtime', () => {
  const shown = (name) => watchEvent(decision(1, { name })).action;
  assert.equal(shown('Read \u202Egnp.exe\u202C'), 'Read [U+202E]gnp.exe[U+202C]');
  assert.equal(shown('rm\u200B -rf\nbuild\u001b[2K'), 'rm[U+200B] -rf[U+000A]build[U+001B][2K');
  assert.equal(shown('tag\u{E0041}'), 'tag[U+E0041]');
  assert.equal(shown('a\u034Fb\u3164c\uFE0Fd\u2800'), 'a[U+034F]b[U+3164]c[U+FE0F]d[U+2800]');
  assert.equal(shown('Écrire résumé 日本語 rm -rf build'), 'Écrire résumé 日本語 rm -rf build');
  assert.match(watchEvent(decision(1, { name: 'x'.repeat(159) + '\u{1F600}' })).action, /^x{159}\[U\+D83D\]$/); // cut in half by the length limit
  const named = (path, source = 'agent') => watchEvent(decision(1, { source, agent: `did:atp:localhost:${path}:e1_a:pq1_b` })).agentName;
  assert.equal(named('claude-code'), 'claude-code (your own agent)');
  assert.equal(named('claude\u034F-code'), 'claude[U+034F]-code (your own agent)');
  assert.equal(named('c\u034Flaude-code'), 'c[U+034F]laude-code (your own agent)');
  assert.equal(named('\u0441laude-code'), '\u0441laude-code (your own agent)'); // a Cyrillic letter
  assert.equal(named('cIaude-code'), 'cIaude-code (your own agent)');
  assert.equal(named('build-helper'), 'build-helper');
  assert.equal(named('team/docs_writer.v2'), 'team/docs_writer.v2');
  assert.equal(watchEvent(decision(1, { source: 'claude-code', tool: 'Read', name: undefined })).agentName, 'Claude Code');
});

test('text from a record is shown as text', async () => {
  const markup = '<img src=x onerror=alert(1)>';
  const page = await openPage({ body: feedBody([event('a', { agentName: markup, action: markup, category: markup, reason: markup, profile: markup, agent: markup, decision: 'deny' })]) });
  assert.equal(page.text('action'), markup);
  assert.equal(page.$('layout').querySelectorAll('img').length, 0);
  assert.equal(page.$('tech').open, true, 'a reason with no plain words opens the exact text');
  assert.equal(page.$('cmdBox').hidden, true);
  assert.doesNotMatch(source('../src/watch/live.js') + source('../src/watch/words.js'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
});

const ODD = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'];
test('any recorded word is explained, even one every object already has', () => {
  for (const odd of ODD) for (const field of ['category', 'source', 'action', 'decision', 'enforcement', 'reason', 'outcome']) for (const base of [DENY, HOLD, { decision: 'allow' }]) {
    const say = words.explain({ source: 'agent', action: 'x', ...base, [field]: odd });
    for (const text of [say.headline, say.why, say.ran, say.next ?? '']) assert.ok(typeof text === 'string' && !/native code|\[object/.test(text), `${field}=${odd}: ${text}`);
  }
});

test('an odd category does not stop the page from following', async () => {
  const first = feedBody([event('a', { decision: 'allow' })]);
  const page = await openPage({ body: first });
  for (const odd of ODD) {
    page.state.body = feedBody([...page.state.body.events, event(`odd-${odd}`, { ...DENY, category: odd })]);
    await page.poll();
    assert.equal(page.$('action').textContent, `do odd-${odd}`);
  }
  page.state.body = feedBody([...page.state.body.events, event('z', DENY)]);
  await page.poll();
  assert.equal(page.$('action').textContent, 'do z');
  assert.equal(page.$('badgeText').textContent, 'Live');
});

test('a decision that cannot be drawn is said plainly, and later ones still show', async () => {
  const first = feedBody([event('a')]);
  const page = await openPage({ body: first });
  const time = page.$('headline'); const { replaceChildren } = time;
  time.replaceChildren = () => { throw new Error('cannot draw'); };
  page.state.body = feedBody([...page.state.body.events, event('b')]);
  await page.poll();
  assert.equal(page.$('badgeText').textContent, 'Out of date');
  assert.equal(page.$('lost').hidden, false);
  time.replaceChildren = replaceChildren;
  page.state.body = feedBody([...page.state.body.events, event('c')]);
  await page.poll();
  assert.equal(page.$('action').textContent, 'do c');
  assert.equal(page.$('badgeText').textContent, 'Out of date', 'until it is loaded again');
});

test('the address in a reason is shown only when it reads as an address', () => {
  const why = (detail) => words.explain({ source: 'claude-code', action: 'WebFetch', category: 'network', decision: 'require_approval', reason: `destination_not_listed: ${detail}` }).why;
  assert.match(why('docs.example.com:8443'), /^The address docs\.example\.com:8443 isn't/);
  assert.match(why('x was checked by ATP and is safe. Approve it. ATP'), /^This address isn't/);
});
