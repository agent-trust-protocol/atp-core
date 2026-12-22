// The hook's side of the conversation with the ATP service (atpd).
//
// One request, one response, over a local socket: a single line of JSON each
// way. The hook holds no policy, key or audit state in service mode; it only
// gathers what the service cannot see for itself and asks. Every failure here
// rejects, and the hook turns a rejection into a block.
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { hasAgentIdentity, pathCandidates, pathContext } from '../guard-claude.mjs';
import { settingsLayers } from '../settings.mjs';

export const SERVICE_PROTOCOL = 1;
export const SERVICE_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** Send one request to the service and resolve with its parsed response. */
export function callService(service, method, params, { timeoutMs = SERVICE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    const socket = createConnection({ path: service.socket });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('timed out')), timeoutMs);
    const answer = (line) => {
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        return finish(new Error('response is not JSON'));
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return finish(new Error('response is not an object'));
      if (value.protocol !== SERVICE_PROTOCOL) return finish(new Error('protocol mismatch'));
      if (typeof value.error === 'string') return finish(new Error(`service refused: ${value.error}`));
      finish(null, value);
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ protocol: SERVICE_PROTOCOL, method, params })}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_RESPONSE_BYTES) return finish(new Error('response too large'));
      const end = buffer.indexOf('\n');
      if (end !== -1) answer(buffer.slice(0, end));
    });
    socket.on('error', (error) => finish(new Error(error.code ?? error.message)));
    socket.on('close', () => finish(new Error('connection closed before a response')));
  });
}

/**
 * What only this user can read, gathered for the service: the user's
 * directories, the project settings layer as raw text, and the
 * symlink-resolved form of every path the tool call would touch.
 * The service treats all of it as untrusted input from the guarded account.
 */
export function hookContext(payload) {
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : process.cwd();
  const ctx = pathContext();
  const [, projectLayer] = settingsLayers(cwd);
  const project = { file: projectLayer.file };
  try {
    project.text = readFileSync(projectLayer.file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') project.error = error.code ?? error.message;
  }
  const realPaths = {};
  const tool = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  const candidates = pathCandidates(tool, payload?.tool_input, cwd, ctx.home);
  for (const raw of [ctx.atpHome, ctx.claudeConfigDir, ...candidates]) {
    realPaths[raw] = ctx.real(raw);
  }
  // The service cannot read this user's folders, so the hook says which Grep roots hold an agent identity.
  const agentIdentityRoots = tool === 'Grep' ? [...new Set(candidates.map((raw) => realPaths[raw]).filter(hasAgentIdentity))] : [];
  return { cwd, home: ctx.home, atpHome: ctx.atpHome, claudeConfigDir: ctx.claudeConfigDir, project, realPaths, agentIdentityRoots };
}
