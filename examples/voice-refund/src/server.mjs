// Two local servers: one for the voice agent's tools (the only one to put behind a tunnel),
// and one for the decision page, which stays on this machine.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createDesk } from './desk.mjs';
import { openLedger } from './ledger.mjs';
import { LIMIT_CENTS } from './policy.mjs';
import { openRecord, verifyEntries } from './record.mjs';

const MAX_BODY = 10_000;
const PAGE = new URL('../public/', import.meta.url);
const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const digest = (text) => createHash('sha256').update(String(text ?? '')).digest();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, {
    'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) throw new HttpError(413, 'Request is too large');
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Request is not valid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request must be a JSON object');
  return body;
}

const listen = (handler, port) => new Promise((resolve, reject) => {
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      if (!(error instanceof HttpError)) console.error(error);
      send(res, error.status ?? 500, { status: 'error', say: 'I could not complete that request.', detail: error.status ? error.message : 'Internal error' });
    });
  });
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
});
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

export async function startServers({ dir, secret, toolPort, pagePort }) {
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('VOICE_REFUND_SECRET must be at least 16 characters');
  const ledger = openLedger(dir);
  const record = await openRecord(dir);
  const desk = createDesk({ ledger, record });
  const expected = digest(secret);

  const tools = await listen(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method !== 'POST' || !['/tools/lookup-order', '/tools/request-refund'].includes(path)) throw new HttpError(404, 'Not found');
    if (!timingSafeEqual(digest(req.headers['x-demo-secret']), expected)) throw new HttpError(401, 'Wrong or missing secret');
    const body = await readJson(req);
    send(res, 200, path === '/tools/lookup-order' ? desk.lookupOrder(body.order_id)
      : await desk.requestRefund({ callId: body.call_id, orderId: body.order_id, amount: body.amount }));
  }, toolPort);

  let page;
  try {
    page = await listen(async (req, res) => {
      // Stops another website from reaching this page through a borrowed host name.
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) throw new HttpError(403, 'Open this page on this machine');
      if (req.method !== 'GET') throw new HttpError(405, 'This page is read-only');
      const path = new URL(req.url, 'http://localhost').pathname;
      if (path === '/api/state') {
        const entries = record.entries().map(({ signatures, ...entry }) => entry);
        return send(res, 200, { agent: record.did, limitCents: LIMIT_CENTS, orders: ledger.all().map(({ refunds, ...order }) => order), entries, verified: (await record.verify()).ok });
      }
      if (path === '/api/edit-check') {
        // Change one decision in a copy held in memory, then verify the copy.
        const copy = record.entries();
        const target = copy.findLast((entry) => entry.decision === 'require_approval') ?? copy.findLast((entry) => entry.decision);
        if (!target) return send(res, 200, { available: false });
        const from = target.decision;
        target.decision = from === 'allow' ? 'deny' : 'allow';
        const result = await verifyEntries(copy, record.publicKeys, record.did);
        return send(res, 200, { available: true, seq: target.seq, from, to: target.decision, caught: !result.ok, reason: result.reason });
      }
      if (!Object.hasOwn(FILES, path)) throw new HttpError(404, 'Not found');
      const [name, type] = FILES[path];
      send(res, 200, readFileSync(new URL(name, PAGE)), type);
    }, pagePort);
  } catch (error) {
    tools.close();
    throw error;
  }

  return {
    toolUrl: urlOf(tools),
    pageUrl: urlOf(page),
    close: () => Promise.all([tools, page].map((server) => new Promise((done) => { server.close(done); server.closeAllConnections(); }))),
  };
}
