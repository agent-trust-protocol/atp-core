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
// Known limit of this slice: the service cannot yet tell which local account
// is on the other end of the socket, so any process that can reach the socket
// can ask for a decision and have it recorded. Records carry
// requester: "unverified" until peer credentials are checked.
import { createConnection, createServer } from 'node:net';
import { chmodSync, existsSync, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { recordDecision } from '../audit.mjs';
import { decideClaude } from '../guard-claude.mjs';
import { atpHome, paths } from '../home.mjs';
import { claudeDecisionRecord, claudeOutcomeRecord, OUTCOME_EVENTS } from '../hook.mjs';
import { composeSettings, readLayer, SettingsError } from '../settings.mjs';
import { SERVICE_PROTOCOL } from './client.mjs';

export const MAX_REQUEST_BYTES = 1024 * 1024;
export const CONNECTION_TIMEOUT_MS = 5000;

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
  return {
    home: absolute(context.home, 'context.home'),
    atpHome: absolute(context.atpHome, 'context.atpHome'),
    claudeConfigDir: absolute(context.claudeConfigDir, 'context.claudeConfigDir'),
    protectedRoots: [serviceHome],
    real: (path) => {
      if (!table.has(path)) throw new RequestError('context.realPaths is missing a path this decision needs');
      return table.get(path);
    },
  };
}

async function decide(params, serviceHome) {
  if (!isObject(params) || !isObject(params.payload) || !isObject(params.context)) throw new RequestError('claude.decide needs payload and context');
  const { context } = params;
  const cwd = absolute(context.cwd, 'context.cwd');
  const payload = { ...params.payload, cwd };
  const settings = composeSettings(
    { file: paths.settings(), value: readLayer(paths.settings()) },
    projectLayer(context.project),
  );
  const result = decideClaude(payload, settings, pathContextFrom(context, serviceHome));
  // The record is committed before the answer leaves: a decision the service
  // cannot record is not given.
  await recordDecision({ ...claudeDecisionRecord(payload, settings, result), custody: 'service', requester: 'unverified' });
  return { exitCode: result.exitCode, reason: result.reason, output: result.output ?? null };
}

async function outcome(params) {
  if (!isObject(params) || !isObject(params.payload) || !OUTCOME_EVENTS.has(params.payload.hook_event_name)) throw new RequestError('claude.outcome needs a PostToolUse or PostToolUseFailure payload');
  await recordDecision({ ...claudeOutcomeRecord(params.payload), custody: 'service', requester: 'unverified' });
  return { recorded: true };
}

/** Handle one parsed request; resolves with the response object. Never throws. */
export async function handleRequest(request, serviceHome, onInternalError = () => {}) {
  const reply = (body) => ({ protocol: SERVICE_PROTOCOL, ...body });
  try {
    if (!isObject(request) || request.protocol !== SERVICE_PROTOCOL) return reply({ error: 'unsupported protocol' });
    if (request.method === 'ping') return reply({ result: { ok: true } });
    if (request.method === 'claude.decide') return reply({ result: await decide(request.params, serviceHome) });
    if (request.method === 'claude.outcome') return reply({ result: await outcome(request.params) });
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
 * Start the service on `socket`. ATP_HOME of this process is the service's
 * own home. Resolves with { close, socket } once listening.
 * `socketMode` is applied to the socket file; the installer chooses who may connect.
 */
export async function startService({ socket, socketMode = 0o660, log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  if (typeof socket !== 'string' || !isAbsolute(socket)) throw new Error('socket must be an absolute path');
  const serviceHome = realpathSync(atpHome());
  if (existsSync(socket)) {
    if (!lstatSync(socket).isSocket()) throw new Error(`${socket} exists and is not a socket`);
    if (await probe(socket)) throw new Error(`a service is already listening on ${socket}`);
    unlinkSync(socket);
  }
  // One request at a time: decisions append to a hash chain, and order is part of the record.
  let queue = Promise.resolve();
  const server = createServer((conn) => {
    let buffer = '';
    let done = false;
    conn.setEncoding('utf8');
    conn.setTimeout(CONNECTION_TIMEOUT_MS, () => conn.destroy());
    conn.on('error', () => {});
    const answer = (response) => conn.end(`${JSON.stringify(response)}\n`);
    conn.on('data', (chunk) => {
      if (done) return;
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
      queue = queue.then(() => handleRequest(request, serviceHome, (error) => log(`atpd: internal error: ${error.message}`))).then(answer, () => conn.destroy());
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  chmodSync(socket, socketMode);
  log(`atpd: listening on ${socket} (home ${serviceHome})`);
  return {
    socket,
    close: () => new Promise((resolve) => server.close(() => { try { unlinkSync(socket); } catch { /* gone */ } resolve(); })),
  };
}
