// Hook entry points invoked by agent runtimes:
//   atp guard hook claude-code   (Claude Code PreToolUse)
//   atp guard hook hermes        (Hermes pre_tool_call)
//   (the same Claude Code command also receives PreSkillShellCommand,
//    PostToolUse and PostToolUseFailure events)
// They read one JSON event on stdin and must never fail open.
import { readFileSync } from 'node:fs';
import { recordDecision } from './audit.mjs';
import { decideClaude } from './guard-claude.mjs';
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

const OUTCOME_EVENTS = new Set(['PostToolUse', 'PostToolUseFailure']);
const str = (value) => (typeof value === 'string' ? value : null);

/**
 * PostToolUse / PostToolUseFailure: record what the runtime reports happened.
 * This is an observation reported by Claude Code, linked to the decision by
 * tool_use_id; it is never a decision and never blocks (exit 0 always).
 * Tool input and output are not stored.
 */
async function recordClaudeOutcome(payload, stderr) {
  let outcome = 'succeeded';
  if (payload.hook_event_name === 'PostToolUseFailure') outcome = payload.is_interrupt === true ? 'interrupted' : 'failed';
  await audit({
    kind: 'outcome',
    source: 'claude-code',
    event: payload.hook_event_name,
    tool: str(payload.tool_name),
    toolUseId: str(payload.tool_use_id),
    session: str(payload.session_id),
    agentId: str(payload.agent_id),
    outcome,
    reportedBy: `claude-code:${payload.hook_event_name}`,
  }, stderr);
  return 0;
}

export async function runClaudeHook({ stdout = process.stdout, stderr = process.stderr, input } = {}) {
  let payload;
  try {
    payload = JSON.parse(input ?? readStdin());
  } catch {
    stderr.write('ATP: invalid hook input; blocking\n');
    return 2;
  }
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
  await audit({
    kind: 'decision',
    source: 'claude-code',
    event: payload.hook_event_name,
    tool: payload.tool_name ?? null,
    category: result.category,
    decision: result.decision,
    enforcement: result.enforcement,
    reason: result.reason,
    profile: settings.profile,
    ...(result.detail?.projectProfile ? { projectProfile: result.detail.projectProfile } : {}),
    session: str(payload.session_id),
    toolUseId: str(payload.tool_use_id),
    agentId: str(payload.agent_id),
  }, stderr);
  if (result.exitCode === 2) {
    stderr.write(`${result.reason}\n`);
    return 2;
  }
  if (result.output) stdout.write(`${JSON.stringify(result.output)}\n`);
  return 0;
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
