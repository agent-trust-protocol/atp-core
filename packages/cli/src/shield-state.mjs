// ATP Shield (the experimental ATP service, `atp service`) as one welcome-screen
// line. It reads the same administrator-owned declaration the guard hook reads,
// so "active" here means the hook would send this account's tool calls to the
// service. Only a file read and a stat: nothing here can slow or break start-up.
import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { ServiceConfigError, readServiceConfig, serviceLayout } from './service/layout.mjs';

/**
 * One of: active, stopped (enrolled, but the service's socket for this account
 * is missing, so guarded tool calls are blocked), not-enrolled (installed, but
 * this account isn't enrolled, so its guarded tool calls are blocked),
 * problem (a declaration that can't be trusted or read, also blocking),
 * not-installed, unsupported (not Linux).
 * The parameters are for tests.
 */
export function shieldState({ os = platform(), readConfig = readServiceConfig, exists = existsSync } = {}) {
  if (!serviceLayout(os)) return 'unsupported';
  try {
    const config = readConfig();
    if (config === null) return 'not-installed';
    return exists(config.socket) ? 'active' : 'stopped';
  } catch (error) {
    if (error instanceof ServiceConfigError && /not enrolled/.test(error.message)) return 'not-enrolled';
    return 'problem';
  }
}

const WORDS = {
  active: ['green', '● active'],
  stopped: ['red', '○ stopped · /service status'],
  'not-enrolled': ['red', '○ not enrolled · /service status'],
  problem: ['red', '○ setup problem · /service status'],
  'not-installed': ['dim', 'not installed'],
  unsupported: ['dim', 'Linux only for now'],
};

/** The welcome line's value, given the colour helpers from ui.mjs. */
export function shieldLine(state, c) {
  const [tone, words] = WORDS[state] ?? WORDS.problem;
  return `ATP Shield™ ${c.dim('·')} ${c[tone](words)}`;
}
