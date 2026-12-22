// Agent Watch: a loopback-only page that follows agent decisions.
//   atp watch          live: the decisions in this account's audit trail, or,
//                      with ATP Shield installed, this account's decisions
//                      from the service's trail
//   atp watch --demo   a recorded replay with simulated events
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { paths } from './home.mjs';
import { callService } from './service/client.mjs';
import { readServiceConfig } from './service/layout.mjs';
import { recentEvents } from './watch-events.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/watch.css', ['watch.css', 'text/css; charset=utf-8']],
  ['/watch.js', ['watch.js', 'text/javascript; charset=utf-8']],
  ['/atp-mark.png', ['atp-mark.png', 'image/png']],
]);

export const WATCH_LIMIT = 50;

/**
 * Where live events come from: ATP Shield when this machine declares it
 * (this account's own records only), otherwise this ATP home's audit trail.
 * Never throws: a problem is reported to the page as `error`.
 * `serviceConfig` and `call` are for tests.
 */
export async function liveEvents({ serviceConfig = readServiceConfig, call = callService } = {}) {
  let service;
  try {
    service = serviceConfig();
  } catch (error) {
    return { source: 'ATP Shield', events: [], error: `ATP Shield setup problem: ${error.message}` };
  }
  if (service) {
    try {
      const response = await call(service, 'audit.recent', { limit: WATCH_LIMIT });
      const events = response?.result?.events;
      if (!Array.isArray(events)) return { source: 'ATP Shield', events: [], error: 'malformed response from ATP Shield' };
      return { source: 'ATP Shield', events };
    } catch (error) {
      return { source: 'ATP Shield', events: [], error: `ATP Shield unavailable (${error.message})` };
    }
  }
  try {
    return { source: paths.audit(), events: recentEvents({ limit: WATCH_LIMIT }) };
  } catch (error) {
    return { source: paths.audit(), events: [], error: `could not read the audit trail (${error.code ?? error.message})` };
  }
}

/** Serve Agent Watch on a random loopback port. `live` adds /events.json and turns the page's live mode on. */
export async function serveWatch({ open = true, live = false, events = liveEvents } = {}) {
  const content = new Map(await Promise.all([...assets].map(async ([route, [file, type]]) => {
    let body = await readFile(new URL(`./watch/${file}`, import.meta.url));
    if (live && route === '/') body = Buffer.from(body.toString('utf8').replace('<html lang="en">', '<html lang="en" data-mode="live">'));
    return [route, { type, body }];
  })));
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
    if (live && req.url === '/events.json') {
      const body = JSON.stringify(await events());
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

export function watchLive({ open = true, events } = {}) {
  return serveWatch({ open, live: true, events });
}
