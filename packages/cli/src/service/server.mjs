// The ATP service (atpd): decides, signs and records on behalf of a guarded
// user, from its own account.
//
// It owns the trusted policy, the signing key and the audit trail in its own
// ATP home, which the guarded user cannot read or write. Hooks connect over a
// local socket, send one JSON line and get one back (see client.mjs).
//
// Everything a hook sends is input from the guarded account and is treated as
// untrusted: the project settings layer can only tighten the trusted policy,
// and a request the service cannot fully understand gets an error, which the
// hook turns into a block. The service never answers "allow" by default.
//
// Who is asking: when installed, each enrolled account has its own socket in a
// directory only that account can enter, and records carry requester "uid:<n>"
// on the basis of those permissions. A socket started by hand with --socket
// has no such guarantee and its records carry requester "unverified".
// Either way, a process running as an enrolled account can still send the
// service requests of its own making; the record says which account, not
// that Claude Code sent it.
import { loadIdentity } from '../identity.mjs';
import { createConnection, createServer } from 'node:net';
import { chmodSync, existsSync, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { recordDecision } from '../audit.mjs';
import { decideClaude } from '../guard-claude.mjs';
import { stopAgent, stopClaude } from '../studio-link.mjs';
import { atpHome, paths } from '../home.mjs';
import { claudeDecisionRecord, claudeOutcomeRecord, OUTCOME_EVENTS } from '../hook.mjs';
import { composeSettings, readLayer, SettingsError } from '../settings.mjs';
import { SERVICE_PROTOCOL } from './client.mjs';
import { AgentRequestError, agentDecisionRecord, decideAgent, verifyAgentRequest } from '../guard-agent.mjs';
import { recentEvents } from '../watch-events.mjs';

export const MAX_REQUEST_BYTES = 1024 * 1024;
export const CONNECTION_TIMEOUT_MS = 5000;
/**
 * At most this many connections may be open on one socket (so, when installed,
 * from one enrolled account) at a time. With the request size limit this bounds
 * the memory one account can make the service hold, and it stops one account
 * using up the service's file descriptors.
 */
export const MAX_CONNECTIONS_PER_SOCKET = 32;

/**
 * Request rate limit, kept separately for each socket (so, when installed,
 * for each enrolled account). A token bucket: `burst` requests may arrive at
 * once, and the allowance comes back at `refillPerSecond`. The defaults are
 * loose on purpose: Claude Code can fire many tool calls in quick succession,
 * and each one is a decision request followed by an outcome report.
 * `windowMs` is how often, at most, a limited socket adds one record to the
 * audit trail saying how many requests were refused.
 */
export const DEFAULT_RATE_LIMIT = Object.freeze({ burst: 60, refillPerSecond: 20, windowMs: 60_000 });
export const RATE_LIMITED_ERROR = 'rate limited';

function rateLimitOptions(given) {
  if (given !== undefined && !isObject(given)) throw new Error('rateLimit must be an object');
  const options = { ...DEFAULT_RATE_LIMIT, ...given };
  if (!Number.isInteger(options.burst) || options.burst < 1) throw new Error('rateLimit.burst must be a whole number of at least 1');
  if (!Number.isFinite(options.refillPerSecond) || options.refillPerSecond <= 0) throw new Error('rateLimit.refillPerSecond must be a number above 0');
  if (!Number.isFinite(options.windowMs) || options.windowMs < 1) throw new Error('rateLimit.windowMs must be at least 1');
  return { burst: options.burst, refillPerSecond: options.refillPerSecond, windowMs: options.windowMs };
}

/** One socket's allowance. `take()` is true when the request may proceed. The clock only moves forwards. */
function tokenBucket({ burst, refillPerSecond }, clock = () => performance.now()) {
  let tokens = burst;
  let last = clock();
  return {
    take() {
      const now = clock();
      tokens = Math.min(burst, tokens + ((now - last) / 1000) * refillPerSecond);
      last = now;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    },
  };
}

class RequestError extends Error {}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const absolute = (value, name) => {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new RequestError(`${name} must be an absolute path`);
  return value;
};

/** The project layer as the hook read it: absent, raw text to parse, or unreadable (which blocks). */
function projectLayer(project) {
  if (project === undefined) return undefined;
  if (!isObject(project)) throw new RequestError('context.project must be an object');
  const file = absolute(project.file, 'context.project.file');
  if (project.error !== undefined) throw new SettingsError(`${file}: unreadable (${String(project.error).slice(0, 64)})`);
  if (project.text === undefined) return { file, value: undefined };
  if (typeof project.text !== 'string') throw new RequestError('context.project.text must be a string');
  try {
    return { file, value: JSON.parse(project.text) };
  } catch (error) {
    throw new SettingsError(`${file}: ${error.message}`);
  }
}

/**
 * Path context for a decision made on another user's behalf. The service
 * cannot resolve that user's symlinks, so it uses the hook's resolutions and
 * refuses to decide when one it needs is missing.
 */
function pathContextFrom(context, serviceHome) {
  if (!isObject(context.realPaths)) throw new RequestError('context.realPaths must be an object');
  const table = new Map();
  for (const [raw, real] of Object.entries(context.realPaths)) table.set(absolute(raw, 'context.realPaths key'), absolute(real, 'context.realPaths value'));
  table.set(serviceHome, serviceHome);
  if (context.agentIdentityRoots !== undefined && !Array.isArray(context.agentIdentityRoots)) throw new RequestError('context.agentIdentityRoots must be an array');
  const roots = new Set((context.agentIdentityRoots ?? []).map((p) => absolute(p, 'context.agentIdentityRoots entry')));
  return {
    home: absolute(context.home, 'context.home'),
    atpHome: absolute(context.atpHome, 'context.atpHome'),
    claudeConfigDir: absolute(context.claudeConfigDir, 'context.claudeConfigDir'),
    protectedRoots: [serviceHome],
    agentIdentityUnder: (path) => roots.has(path),
    real: (path) => {
      if (!table.has(path)) throw new RequestError('context.realPaths is missing a path this decision needs');
      return table.get(path);
    },
  };
}

async function decide(params, serviceHome, requester) {
  if (!isObject(params) || !isObject(params.payload) || !isObject(params.context)) throw new RequestError('claude.decide needs payload and context');
  const { context } = params;
  const cwd = absolute(context.cwd, 'context.cwd');
  const payload = { ...params.payload, cwd };
  const settings = composeSettings(
    { file: paths.settings(), value: readLayer(paths.settings()) },
    projectLayer(context.project),
  );
  const result = await stopClaude(payload, decideClaude(payload, settings, pathContextFrom(context, serviceHome)));
  // The record is committed before the answer leaves: a decision the service
  // cannot record is not given.
  await recordDecision({ ...claudeDecisionRecord(payload, settings, result), custody: 'service', ...requester });
  return { exitCode: result.exitCode, reason: result.reason, output: result.output ?? null };
}

async function outcome(params, requester) {
  if (!isObject(params) || !isObject(params.payload) || !OUTCOME_EVENTS.has(params.payload.hook_event_name)) throw new RequestError('claude.outcome needs a PostToolUse or PostToolUseFailure payload');
  await recordDecision({ ...claudeOutcomeRecord(params.payload), custody: 'service', ...requester });
  return { recorded: true };
}

/**
 * An agent's signed request (see guard-agent.mjs). The service checks the
 * signatures itself, decides with its own policy (a project layer from the
 * agent's working directory can only tighten it) and records under its key.
 */
async function agentDecide(params, requester) {
  if (!isObject(params) || !isObject(params.request)) throw new RequestError('agent.decide needs request');
  if (params.context !== undefined && !isObject(params.context)) throw new RequestError('context must be an object');
  let statement;
  try {
    statement = await verifyAgentRequest(params.request);
  } catch (error) {
    if (error instanceof AgentRequestError) throw new RequestError(error.message);
    throw error;
  }
  const settings = composeSettings(
    { file: paths.settings(), value: readLayer(paths.settings()) },
    projectLayer(params.context?.project),
  );
  const result = await stopAgent(decideAgent(statement, settings));
  await recordDecision({ ...agentDecisionRecord(statement, result), custody: 'service', ...requester });
  return { exitCode: result.exitCode, decision: result.decision, reason: result.reason, profile: result.profile };
}

export const MAX_RECENT = 200;

/**
 * For Agent Watch: this account's own recent decisions, as watch events. A
 * record goes back only to the socket whose requester it carries, so an
 * enrolled account never sees another account's activity.
 */
function auditRecent(params, requester) {
  if (params !== undefined && !isObject(params)) throw new RequestError('audit.recent params must be an object');
  const limit = params?.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECENT) throw new RequestError(`limit must be a whole number from 1 to ${MAX_RECENT}`);
  return { events: recentEvents({ limit, keep: (record) => record?.requester === requester.requester }) };
}

/** Handle one parsed request; resolves with the response object. Never throws. */
export const UNVERIFIED = Object.freeze({ requester: 'unverified' });

export async function handleRequest(request, serviceHome, onInternalError = () => {}, requester = UNVERIFIED) {
  const reply = (body) => ({ protocol: SERVICE_PROTOCOL, ...body });
  try {
    if (!isObject(request) || request.protocol !== SERVICE_PROTOCOL) return reply({ error: 'unsupported protocol' });
    if (request.method === 'ping') return reply({ result: { ok: true } });
    if (request.method === 'claude.decide') return reply({ result: await decide(request.params, serviceHome, requester) });
    if (request.method === 'claude.outcome') return reply({ result: await outcome(request.params, requester) });
    if (request.method === 'agent.decide') return reply({ result: await agentDecide(request.params, requester) });
    if (request.method === 'audit.recent') return reply({ result: auditRecent(request.params, requester) });
    return reply({ error: 'unknown method' });
  } catch (error) {
    // The message goes to the guarded account; keep it to what that account sent or already knows.
    if (error instanceof RequestError || error instanceof SettingsError) return reply({ error: error.message });
    onInternalError(error);
    return reply({ error: 'internal error' });
  }
}

function probe(socket) {
  return new Promise((resolve) => {
    const conn = createConnection({ path: socket });
    conn.on('connect', () => { conn.destroy(); resolve(true); });
    conn.on('error', () => resolve(false));
  });
}

/**
 * Start the service. ATP_HOME of this process is the service's own home.
 *   - `sockets: [{ path, uid }]` (installed mode): one socket per enrolled
 *     account. The directory each lives in is readable only by that account,
 *     so the socket a request arrives on says who sent it.
 *   - `socket` (foreground/development): one socket, requester unverified.
 *   - `rateLimit: { burst, refillPerSecond, windowMs }`: the request limit
 *     each socket gets for itself (see DEFAULT_RATE_LIMIT).
 * Resolves with { close, sockets } once every socket is listening.
 */
// `clock` is for tests only: it lets the rate limit be exercised without depending on how fast the machine is.
export async function startService({ socket, sockets, socketMode = 0o660, rateLimit, clock, requestDeadlineMs = CONNECTION_TIMEOUT_MS, log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const limit = rateLimitOptions(rateLimit);
  const endpoints = sockets ?? [{ path: socket, uid: null }];
  if (!Array.isArray(endpoints) || endpoints.length === 0) throw new Error('no sockets to listen on');
  for (const endpoint of endpoints) {
    if (typeof endpoint.path !== 'string' || !isAbsolute(endpoint.path)) throw new Error('socket must be an absolute path');
    if (endpoint.uid !== null && !Number.isInteger(endpoint.uid)) throw new Error('socket uid must be an account id');
  }
  const serviceHome = realpathSync(atpHome());
  // A service without a key would decide and write records nobody can check. Refuse to run instead.
  if (!loadIdentity()) throw new Error('the ATP service has no signing identity in its home; create one as the service account before starting it');
  if (!loadIdentity().mlDsa65?.secretKey) throw new Error('the ATP service identity has no ML-DSA-65 key; the service signs every record with Ed25519 and ML-DSA-65 and will not run with less');
  // One request at a time across every socket: decisions append to one hash chain, and order is part of the record.
  let queue = Promise.resolve();
  const servers = [];
  const limiters = [];
  const closeAll = async () => {
    // Refusals not yet reported go into the trail before the service stops.
    for (const limiter of limiters) limiter.flush();
    await queue;
    await Promise.all(servers.map(({ server, path }) => new Promise((resolve) => server.close(() => { try { unlinkSync(path); } catch { /* gone */ } resolve(); }))));
  };
  try {
    for (const endpoint of endpoints) {
      const { path } = endpoint;
      const requester = endpoint.uid === null ? UNVERIFIED : Object.freeze({ requester: `uid:${endpoint.uid}`, requesterBasis: 'socket-permissions' });
      if (existsSync(path)) {
        if (!lstatSync(path).isSocket()) throw new Error(`${path} exists and is not a socket`);
        if (await probe(path)) throw new Error(`a service is already listening on ${path}`);
        unlinkSync(path);
      }
      // This socket's own allowance and its own count of refusals: one account being limited
      // changes nothing for a request that arrives on another account's socket.
      const bucket = tokenBucket(limit, clock);
      const limiter = {
        refused: 0,
        timer: null,
        // The first refusal opens a window; when it ends, one record says how many requests were refused in it.
        refuse() {
          this.refused += 1;
          if (this.timer) return;
          log(`atpd: rate limit reached on ${path}${endpoint.uid === null ? '' : ` (uid ${endpoint.uid})`}; refusing requests`);
          this.timer = setTimeout(() => this.flush(), limit.windowMs);
          this.timer.unref();
        },
        flush() {
          if (this.timer) clearTimeout(this.timer);
          this.timer = null;
          const count = this.refused;
          this.refused = 0;
          if (count === 0) return;
          queue = queue
            .then(() => recordDecision({ kind: 'rate-limited', count, windowMs: limit.windowMs, burst: limit.burst, refillPerSecond: limit.refillPerSecond, note: 'requests over the rate limit were refused without a decision; the hook blocks a refused call', custody: 'service', ...requester }))
            .catch((error) => log(`atpd: could not record ${count} rate-limited request(s): ${error.message}`));
        },
      };
      limiters.push(limiter);
      let openConnections = 0;
      const server = createServer((conn) => {
        let buffer = '';
        let done = false;
        conn.on('error', () => {});
        // One account may not park connections: past the cap a new one is closed at once.
        if (openConnections >= MAX_CONNECTIONS_PER_SOCKET) { limiter.refuse(); conn.destroy(); return; }
        openConnections += 1;
        // The whole request line must arrive by a fixed deadline. An idle timeout alone is not
        // enough: a caller sending one byte now and then would never trip it.
        const deadline = setTimeout(() => { if (!done) conn.destroy(); }, requestDeadlineMs);
        conn.on('close', () => { openConnections -= 1; clearTimeout(deadline); });
        conn.setEncoding('utf8');
        conn.setTimeout(CONNECTION_TIMEOUT_MS, () => conn.destroy());
        const gone = () => conn.destroyed || conn.readableEnded;
        // Resolves true once the answer has been handed to the socket, false if the other end has gone.
        const deliver = (response) => new Promise((resolve) => {
          if (conn.destroyed) return resolve(false);
          conn.write(`${JSON.stringify(response)}\n`, (error) => { conn.end(); resolve(!error); });
        });
        const answer = (response) => conn.end(`${JSON.stringify(response)}\n`);
        let charged = false;
        conn.on('data', (chunk) => {
          if (done) return;
          // Every request costs one token, taken when its first bytes arrive: before anything is
          // buffered, parsed, decided, signed or written. A refusal is not queued behind decisions.
          if (!charged) {
            charged = true;
            if (!bucket.take()) { done = true; limiter.refuse(); answer({ protocol: SERVICE_PROTOCOL, error: RATE_LIMITED_ERROR }); return; }
          }
          buffer += chunk;
          if (buffer.length > MAX_REQUEST_BYTES) { done = true; answer({ protocol: SERVICE_PROTOCOL, error: 'request too large' }); return; }
          const end = buffer.indexOf('\n');
          if (end === -1) return;
          done = true;
          let request;
          try {
            request = JSON.parse(buffer.slice(0, end));
          } catch {
            answer({ protocol: SERVICE_PROTOCOL, error: 'request is not JSON' });
            return;
          }
          // A hook that has already given up (it timed out and blocked the tool call) must not
          // leave behind a decision it never received. If the hook is known to be gone, skip the
          // request. Otherwise decide, and treat a failed write of the answer as proof that it
          // was not delivered: writing to a socket whose other end has closed fails at once.
          queue = queue
            .then(() => (gone() ? null : handleRequest(request, serviceHome, (error) => log(`atpd: internal error: ${error.message}`), requester)))
            .then(async (response) => {
              if (response === null) return;
              const delivered = await deliver(response);
              if (delivered || request?.method !== 'claude.decide' || !response.result) return;
              const payload = request.params?.payload ?? {};
              const text = (value) => (typeof value === 'string' ? value : undefined);
              await recordDecision({ kind: 'undelivered', runtime: 'claude-code', tool: text(payload.tool_name), toolUseId: text(payload.tool_use_id), sessionId: text(payload.session_id), note: 'the hook disconnected before this decision was delivered; the tool call was blocked', custody: 'service', ...requester }).catch(() => {});
            })
            .catch(() => conn.destroy());
        });
      });
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
      servers.push({ server, path });
      chmodSync(path, socketMode);
      log(`atpd: listening on ${path}${endpoint.uid === null ? '' : ` for uid ${endpoint.uid}`}`);
    }
  } catch (error) {
    await closeAll();
    throw error;
  }
  log(`atpd: home ${serviceHome}`);
  return { sockets: endpoints.map((e) => e.path), socket: endpoints[0].path, close: closeAll };
}
