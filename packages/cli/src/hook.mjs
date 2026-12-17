// Hook entry points invoked by agent runtimes:
//   atp guard hook claude-code   (Claude Code PreToolUse)
//   atp guard hook hermes        (Hermes pre_tool_call)
//   (the same Claude Code command also receives PreSkillShellCommand,
//    PostToolUse and PostToolUseFailure events)
// They read one JSON event on stdin and must never fail open.
import { readFileSync } from 'node:fs';
import { recordDecision, digestOf } from './audit.mjs';
import { decideClaude } from './guard-claude.mjs';
import { callService, hookContext } from './service/client.mjs';
import { readServiceConfig } from './service/layout.mjs';
import { decideHermes } from './guard-hermes.mjs';
import { loadSettings } from './settings.mjs';

function readStdin() {
  return readFileSync(0, 'utf8');
}

async function audit(record, stderr) {
  try {
    await recordDecision(record);
  } catch (error) {
    stderr.write(`atp: audit write failed: ${error.message}\n`);
  }
}

export const OUTCOME_EVENTS = new Set(['PostToolUse', 'PostToolUseFailure']);
const str = (value) => (typeof value === 'string' ? value : null);

/**
 * PostToolUse / PostToolUseFailure: record what the runtime reports happened.
 * This is an observation reported by Claude Code, linked to the decision by
 * tool_use_id; it is never a decision and never blocks (exit 0 always).
 * Tool input and output are not stored.
 */
export function claudeOutcomeRecord(payload) {
  let outcome = 'succeeded';
  if (payload.hook_event_name === 'PostToolUseFailure') outcome = payload.is_interrupt === true ? 'interrupted' : 'failed';
  return {
    kind: 'outcome',
    source: 'claude-code',
    event: str(payload.hook_event_name),
    tool: str(payload.tool_name),
    toolUseId: str(payload.tool_use_id),
    session: str(payload.session_id),
    agentId: str(payload.agent_id),
    outcome,
    reportedBy: `claude-code:${str(payload.hook_event_name) ?? 'unknown'}`,
  };
}

/** The audit record for one Claude Code decision (shared with the ATP service). */
export function claudeDecisionRecord(payload, settings, result) {
  return {
    kind: 'decision',
    source: 'claude-code',
    // Only strings are stored: a caller cannot make the record carry a structure of its own choosing.
    event: str(payload.hook_event_name),
    tool: str(payload.tool_name),
    // What was asked, as a hash: the input itself may hold secrets or file contents and is not stored.
    inputHash: payload.tool_input !== undefined && payload.tool_input !== null ? digestOf(payload.tool_input) : null,
    category: result.category,
    decision: result.decision,
    enforcement: result.enforcement,
    reason: result.reason,
    profile: settings.profile,
    ...(result.detail?.projectProfile ? { projectProfile: result.detail.projectProfile } : {}),
    session: str(payload.session_id),
    toolUseId: str(payload.tool_use_id),
    agentId: str(payload.agent_id),
  };
}

async function recordClaudeOutcome(payload, stderr) {
  await audit(claudeOutcomeRecord(payload), stderr);
  return 0;
}

/** Apply a decision result: print what Claude Code reads and return the exit code. */
function emitClaude(result, stdout, stderr) {
  if (result.exitCode === 2) {
    stderr.write(`${result.reason}\n`);
    return 2;
  }
  if (result.output) stdout.write(`${JSON.stringify(result.output)}\n`);
  return 0;
}

export async function runClaudeHook({ stdout = process.stdout, stderr = process.stderr, input, serviceConfig } = {}) {
  let payload;
  try {
    payload = JSON.parse(input ?? readStdin());
  } catch {
    stderr.write('ATP: invalid hook input; blocking\n');
    return 2;
  }
  let service;
  try {
    // `serviceConfig` is passed by tests only (a value, or a function standing in for the read so a
    // failing read can be exercised); the installed hook always reads the fixed system location.
    service = typeof serviceConfig === 'function' ? serviceConfig() : serviceConfig !== undefined ? serviceConfig : readServiceConfig();
  } catch (error) {
    stderr.write(`ATP: service configuration unreadable (${error.message}); blocking\n`);
    return 2;
  }
  if (service) return runClaudeServiceHook(payload, service, { stdout, stderr });
  if (OUTCOME_EVENTS.has(payload?.hook_event_name)) return recordClaudeOutcome(payload, stderr);
  let result;
  let settings;
  try {
    settings = loadSettings(typeof payload?.cwd === 'string' ? payload.cwd : process.cwd());
    result = decideClaude(payload, settings);
  } catch (error) {
    stderr.write(`ATP: ${error.message}; blocking\n`);
    return 2;
  }
  await audit(claudeDecisionRecord(payload, settings, result), stderr);
  return emitClaude(result, stdout, stderr);
}

/**
 * Service mode: the ATP service (atpd) owns the policy, signing key and audit
 * trail under a separate OS account. The hook gathers what only this user can
 * read (the project layer, symlink-resolved paths) and asks it to decide.
 * Anything short of a well-formed answer blocks the call.
 */
async function runClaudeServiceHook(payload, service, { stdout, stderr }) {
  if (OUTCOME_EVENTS.has(payload?.hook_event_name)) {
    try {
      await callService(service, 'claude.outcome', { payload });
    } catch (error) {
      stderr.write(`atp: outcome not recorded: ${error.message}\n`);
    }
    return 0;
  }
  let response;
  try {
    response = await callService(service, 'claude.decide', { payload, context: hookContext(payload) });
  } catch (error) {
    stderr.write(`ATP: service unavailable (${error.message}); blocking\n`);
    return 2;
  }
  const result = response?.result;
  if (!result || ![0, 2].includes(result.exitCode) || typeof result.reason !== 'string') {
    stderr.write('ATP: malformed service response; blocking\n');
    return 2;
  }
  return emitClaude(result, stdout, stderr);
}

export async function runHermesHook({ stdout = process.stdout, stderr = process.stderr, input } = {}) {
  let payload;
  try {
    payload = JSON.parse(input ?? readStdin());
  } catch {
    stdout.write('{"action":"block","message":"ATP: invalid hook input"}\n');
    return 2;
  }
  let result;
  try {
    result = decideHermes(payload);
  } catch (error) {
    stdout.write(`${JSON.stringify({ action: 'block', message: `ATP: hook configuration error: ${error.message}` })}\n`);
    return 2;
  }
  await audit({
    kind: 'decision',
    source: 'hermes',
    tool: typeof payload?.tool_name === 'string' ? payload.tool_name : null,
    decision: result.decision,
    enforcement: result.directive.action === 'block' ? 'blocked' : result.directive.action === 'approve' ? 'escalated_to_runtime' : 'deferred_to_runtime',
    reason: result.directive.message ?? null,
    profile: result.profile,
  }, stderr);
  stdout.write(`${JSON.stringify(result.directive)}\n`);
  return result.exitCode;
}
