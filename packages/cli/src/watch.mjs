// Agent Watch: a loopback-only page that follows agent decisions.
//   atp watch          live: the decisions in this account's audit trail, or,
//                      with ATP Shield installed, this account's decisions
//                      from the service's trail
//   atp watch --demo   a recorded replay with simulated events
// The live page only reads. It has no way to approve, run or change anything.
import { statSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { readHead, verifyAudit } from './audit.mjs';
import { paths } from './home.mjs';
import { callService } from './service/client.mjs';
import { readServiceConfig } from './service/layout.mjs';
import { followTrail } from './watch-events.mjs';

const demoAssets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/watch.css', ['watch.css', 'text/css; charset=utf-8']],
  ['/watch.js', ['watch.js', 'text/javascript; charset=utf-8']],
  ['/atp-mark.png', ['atp-mark.png', 'image/png']],
]);
const liveAssets = new Map([
  ['/', ['live.html', 'text/html; charset=utf-8']],
  ['/live.css', ['live.css', 'text/css; charset=utf-8']],
  ['/words.js', ['words.js', 'text/javascript; charset=utf-8']],
  ['/live.js', ['live.js', 'text/javascript; charset=utf-8']],
  ['/atp-mark.png', ['atp-mark.png', 'image/png']],
]);

export const WATCH_LIMIT = 50;
/** The most decisions ATP Shield gives back in one answer (MAX_RECENT in service/server.mjs). */
const SHIELD_LIMIT = 200;

/** The size and age of the trail and its end receipt, to notice a change while they are being checked. */
function trailState() {
  return [paths.audit(), paths.auditHead()].map((file) => {
    try { const { size, mtimeMs } = statSync(file); return `${size}:${mtimeMs}`; } catch { return '-'; }
  }).join('|');
}

/**
 * Check this ATP home's trail as `atp audit verify` does, and say what was
 * covered. A record written during the check can look like a fault (the end
 * receipt was read before it), so a failed result only counts when nothing
 * changed meanwhile.
 */
async function checkTrail(now, verify) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = trailState();
    const result = await verify();
    if (result.ok || trailState() === before) {
      return { at: new Date(now()).toISOString(), ok: result.ok, total: result.entries, unsigned: result.unsigned, problems: result.problems.slice(0, 5), problemCount: result.problems.length };
    }
  }
  return { error: 'the record kept changing during the check' };
}

/**
 * What the live page reads: `events()` for each poll, `older(id)` for the
 * decisions before one it already has, and `check()` to verify the record.
 * Comes from ATP Shield when this machine declares it (this account's own
 * decisions only), otherwise from this ATP home's audit trail. Never throws:
 * a problem is reported to the page as `error`. The options are for tests.
 */
export function liveFeed({ serviceConfig = readServiceConfig, call = callService, trail = followTrail(), verify = verifyAudit, now = Date.now } = {}) {
  const SHIELD = { source: 'ATP Shield', custody: 'service' };
  const failed = (from, error) => ({ ...from, events: [], error });
  const service = () => {
    try { return { config: serviceConfig() }; } catch (error) { return { error: `ATP Shield setup problem: ${error.message}` }; }
  };
  // ATP Shield reads only the end of a trail that all its accounts share, so however few decisions come back,
  // older ones may exist: `dropped` is always true here.
  async function fromShield(config) {
    try {
      const response = await call(config, 'audit.recent', { limit: SHIELD_LIMIT });
      const events = response?.result?.events;
      return Array.isArray(events) ? { ...SHIELD, events, dropped: true } : failed(SHIELD, 'malformed response from ATP Shield');
    } catch (error) {
      return failed(SHIELD, `ATP Shield unavailable (${error.message})`);
    }
  }
  /** Counts from the decisions ATP Shield sent; `partial` unless they reach back before today. */
  function countToday(events) {
    const midnight = new Date(now()).setHours(0, 0, 0, 0);
    const today = { allow: 0, require_approval: 0, deny: 0, partial: !(Date.parse(events[0]?.time) < midnight) };
    for (const event of events) if (Date.parse(event.time) >= midnight) today[event.decision === 'allow' || event.decision === 'require_approval' ? event.decision : 'deny'] += 1;
    return today;
  }
  function readTrail() {
    const from = { source: paths.audit(), custody: 'local' };
    try {
      // Read first, so a record written in between can only make the trail longer than its end receipt says.
      const said = readHead()?.count;
      const body = trail.read(now());
      if (Number.isSafeInteger(said) && said > body.trail.total) body.trail.expected = said;
      return { ...from, ...body };
    } catch (error) { return failed(from, `could not read the audit trail (${error.code ?? error.message})`); }
  }
  let running = null; // one check at a time, however many tabs ask
  return {
    async events() {
      const { config, error } = service();
      if (error) return failed(SHIELD, error);
      if (config) {
        const { dropped, ...body } = await fromShield(config);
        if (body.error) return body;
        const reports = body.events.slice(0, -WATCH_LIMIT).filter((event) => event.outcome).map(({ id, outcome }) => ({ id, outcome }));
        return { ...body, events: body.events.slice(-WATCH_LIMIT), more: body.events.length > WATCH_LIMIT, reports, today: countToday(body.events) };
      }
      const { dropped, ...body } = readTrail();
      return { ...body, events: body.events.slice(-WATCH_LIMIT), more: body.events.length > WATCH_LIMIT };
    },
    async older(id) {
      const { config, error } = service();
      if (error) return failed(SHIELD, error);
      const body = config ? await fromShield(config) : readTrail();
      if (body.error) return body;
      const end = body.events.findIndex((event) => event.id === id);
      const start = Math.max(0, end - WATCH_LIMIT);
      const more = end > 0 && start > 0;
      // `limited`: this is as far back as the page can go, though the record may go further.
      return { events: end > 0 ? body.events.slice(start, end) : [], more, limited: !more && body.dropped === true };
    },
    async check() {
      const { config, error } = service();
      if (error) return { error };
      if (config) return { error: 'ATP Shield keeps this record, and this account cannot read it' };
      running ??= checkTrail(now, verify).catch((problem) => ({ error: `could not check the record (${problem.code ?? problem.message})` })).finally(() => { running = null; });
      return running;
    },
  };
}

/** One read of the live feed. */
export function liveEvents(options) {
  return liveFeed(options).events();
}

/** Which live feed a URL asks for, as a function to call, or null. The id in older.json is a record id: hex or a time. */
function feedRequest(url, feed) {
  if (url === '/events.json') return () => feed.events();
  if (url === '/check.json') return () => feed.check();
  const older = /^\/older\.json\?before=([A-Za-z0-9:.-]{1,64})$/.exec(url);
  return older ? () => feed.older(older[1]) : null;
}

/** Serve Agent Watch on a random loopback port: the live page with its read-only feed, or the demo replay with none. */
export async function serveWatch({ open = true, live = false, feed = live ? liveFeed() : null } = {}) {
  const content = new Map(await Promise.all([...(live ? liveAssets : demoAssets)].map(async ([route, [file, type]]) => (
    [route, { type, body: await readFile(new URL(`./watch/${file}`, import.meta.url)) }]
  ))));
  const csp = `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self';${live ? " connect-src 'self';" : ''} frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  const server = createServer(async (req, res) => {
    const address = server.address();
    if (req.headers.host !== `127.0.0.1:${address.port}`) {
      res.writeHead(403).end();
      return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const headers = { 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
    const answer = live ? feedRequest(req.url, feed) : null;
    if (answer) {
      // Another site's page can make the browser send a request here. It could not read the answer, but a check
      // costs work, so only this page is answered. Browsers set this header; other clients send none.
      if (!['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site'])) {
        res.writeHead(403).end();
        return;
      }
      const body = JSON.stringify(await answer());
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8' }).end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    const file = content.get(req.url);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Type': file.type }).end(req.method === 'HEAD' ? undefined : file.body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  process.stdout.write(live ? `ATP Agent Watch (live): ${url}\nPress Ctrl+C to stop.\n` : `ATP Agent Watch simulation: ${url}\nPress Ctrl+C to stop.\n`);
  if (open) {
    const launcher = { darwin: 'open', win32: 'explorer.exe' }[process.platform] ?? 'xdg-open';
    const child = spawn(launcher, [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => process.stderr.write('Open the printed URL in your browser.\n'));
    child.unref();
  }
  return { server, url };
}

export function watchDemo({ open = true } = {}) {
  return serveWatch({ open, live: false });
}

export function watchLive({ open = true, feed } = {}) {
  return serveWatch({ open, live: true, feed });
}
