// The link to an ATP Studio, and the stop that comes back over it. Rules: ../SPEC-STUDIO-STOP.md
//
// Off unless a person runs `atp studio connect`. Without a link nothing here runs and no guard
// decision touches the network. With one, the guard asks Studio "am I stopped?" before each action
// it would otherwise let go ahead. It asks every time and keeps no copy of the answer, so a stop
// takes effect at the next action. The question carries the link's token and nothing about the action.
//
// A stop can only tighten: it turns an allow or an ask into a deny, never the reverse.
import { readFileSync, rmSync } from 'node:fs';
import { CLAUDE_TOOLS } from './guard-claude.mjs';
import { ensureHome, paths, writeJson } from './home.mjs';

/** Well inside Claude Code's and Hermes's 10 second hook limit and the service's 5 seconds. */
export const STOP_TIMEOUT_MS = 2500;

export const STOPPED_REASON = 'ATP: stopped from ATP Studio. Every action is refused until someone there lets this identity continue';
export const UNKNOWN_REASON = 'ATP: ATP Studio did not confirm that this identity may continue, so only reading is allowed';

/** HTTPS, or plain HTTP to this machine only: the token must not cross a network in the clear. */
export function studioUrl(value, path) {
  let url;
  try { url = new URL(value); } catch { throw new Error('--to needs the address of your ATP Studio, for example https://studio.example.com'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('--to must be an https:// address');
  if (url.username || url.password || url.search || url.hash) throw new Error('--to must be a plain address, with no sign-in details, query or fragment');
  return new URL(path, url);
}

/** One authenticated call. Never follows a redirect: it could carry the token to another host. */
export async function callStudio(url, token, init = {}, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { ...init.headers, authorization: `Bearer ${token}` } });
  } catch (error) {
    throw new Error(`could not reach ${url.origin} (${error.cause?.code ?? error.name})`);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${url.origin} refused: ${typeof body?.detail === 'string' ? body.detail.slice(0, 300) : `HTTP ${response.status}`}`);
  return body;
}

/** The saved link, or null when there is none. Throws when one exists but cannot be used. */
export function readLink() {
  let text;
  try {
    text = readFileSync(paths.studioLink(), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`the ATP Studio link cannot be read (${error.code ?? error.message})`);
  }
  let link;
  try { link = JSON.parse(text); } catch { throw new Error('the ATP Studio link is damaged'); }
  if (!link || ['origin', 'token', 'did'].some((key) => typeof link[key] !== 'string' || link[key] === '')) throw new Error('the ATP Studio link is damaged');
  return link;
}

async function ask(link, options) {
  const answer = await callStudio(studioUrl(link.origin, '/v1/runtime/stop'), link.token, {}, options);
  if (answer?.did !== link.did || typeof answer.stopped !== 'boolean') throw new Error('ATP Studio gave an answer this version does not understand');
  return answer.stopped ? 'stopped' : 'running';
}

/** 'unlinked', 'running', 'stopped' or 'unknown'. Never throws: anything unclear is 'unknown'. */
export async function stopState(options = {}) {
  try {
    const link = readLink();
    return link === null ? 'unlinked' : await ask(link, { timeoutMs: STOP_TIMEOUT_MS, ...options });
  } catch {
    return 'unknown';
  }
}

/**
 * Claude Code tools that may still run when Studio cannot be reached: they only read, or have no
 * effect outside the session. Taken from ATP's own table, never from settings, which could call a
 * writing tool "session".
 */
function readsOnly(payload) {
  const known = payload?.hook_event_name === 'PreToolUse' && Object.hasOwn(CLAUDE_TOOLS, payload.tool_name) ? CLAUDE_TOOLS[payload.tool_name] : null;
  return known?.mode === 'read' || known?.category === 'session';
}

/** The reason to refuse, or null to leave the decision as it is. A deny needs no question. */
async function refusal(decision, mayReadOnly, state) {
  if (decision === 'deny') return null;
  const now = await state();
  if (now === 'stopped') return STOPPED_REASON;
  return now === 'unknown' && !mayReadOnly ? UNKNOWN_REASON : null;
}

export async function stopClaude(payload, result, state = stopState) {
  const reason = await refusal(result.decision, readsOnly(payload), state);
  // Exit code 2 blocks both a tool call and a skill's shell command.
  return reason === null ? result : { ...result, decision: 'deny', reason, enforcement: 'blocked', output: null, exitCode: 2 };
}

/** Hermes and an agent of your own do not say which actions only read, so none is assumed to. */
export async function stopHermes(result, state = stopState) {
  const reason = await refusal(result.decision, false, state);
  return reason === null ? result : { ...result, decision: 'deny', directive: { action: 'block', message: reason }, exitCode: 2 };
}

export async function stopAgent(result, state = stopState) {
  const reason = await refusal(result.decision, false, state);
  return reason === null ? result : { ...result, decision: 'deny', reason, exitCode: 2 };
}

export async function connectStudio({ to, token, did, fetchImpl }) {
  if (!token) throw new Error('set ATP_STUDIO_TOKEN to the token Studio showed when you connected this machine');
  if (!did) throw new Error('create an identity first: atp identity create');
  const { origin } = studioUrl(to, '/');
  const link = { origin, token, did };
  const answer = await callStudio(studioUrl(origin, '/v1/runtime/stop'), token, {}, { fetchImpl });
  if (answer?.did !== did) throw new Error(`this token is for ${String(answer?.did)}, but this machine signs as ${did}`);
  ensureHome();
  writeJson(paths.studioLink(), link, 0o600);
  return { origin, did };
}

export function disconnectStudio() {
  rmSync(paths.studioLink(), { force: true });
}
