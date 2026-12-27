// Hook entry points invoked by agent runtimes:
//   atp guard hook claude-code   (Claude Code PreToolUse)
//   atp guard hook hermes        (Hermes pre_tool_call)
//   atp guard hook agent --identity <file>   (your own agent, see guard-agent.mjs)
//   (the same Claude Code command also receives PreSkillShellCommand,
//    PostToolUse and PostToolUseFailure events)
// They read one JSON event on stdin and must never fail open.
import { readFileSync } from 'node:fs';
import { recordDecision, digestOf } from './audit.mjs';
import { decideClaude } from './guard-claude.mjs';
import { callService, hookContext } from './service/client.mjs';
import { readServiceConfig } from './service/layout.mjs';
import { decideHermes } from './guard-hermes.mjs';
import { AgentRequestError, agentDecisionRecord, decideAgent, signAgentRequest, verifyAgentRequest } from './guard-agent.mjs';
import { loadSettings, settingsLayers } from './settings.mjs';
import { stopAgent, stopClaude, stopHermes } from './studio-link.mjs';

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
    result = await stopClaude(payload, decideClaude(payload, settings));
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
    result = await stopHermes(decideHermes(payload));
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

/** What an agent reads from the hook: one JSON line, and exit code 0 (go ahead) or 2 (don't). */
function emitAgent(result, stdout, stderr) {
  stdout.write(`${JSON.stringify({ decision: result.decision, reason: result.reason, profile: result.profile ?? null, agent: result.agent ?? null })}\n`);
  if (result.exitCode !== 0) stderr.write(`ATP: ${result.decision}: ${result.reason}\n`);
  return result.exitCode === 0 ? 0 : 2;
}

function blockAgent(reason, stdout, stderr) {
  return emitAgent({ decision: 'deny', reason, exitCode: 2 }, stdout, stderr);
}

/** The project settings layer as raw text, for the service, which cannot read this user's files. */
function projectContext(cwd) {
  const [, projectLayer] = settingsLayers(cwd);
  const project = { file: projectLayer.file };
  try {
    project.text = readFileSync(projectLayer.file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') project.error = error.code ?? error.message;
  }
  return { cwd, project };
}

/**
 * `atp guard hook agent --identity <file>`: an agent asks before it acts.
 * Input: one JSON object `{ actionType, state?, name?, input? }` on stdin.
 * Output: one JSON line `{ decision, reason, profile, agent }`; exit 0 to go
 * ahead, 2 for anything else, including every error.
 */
export async function runAgentHook({ stdout = process.stdout, stderr = process.stderr, input, identityFile, serviceConfig, cwd = process.cwd() } = {}) {
  let payload;
  try {
    payload = JSON.parse(input ?? readStdin());
  } catch {
    return blockAgent('invalid hook input', stdout, stderr);
  }
  let request;
  try {
    request = await signAgentRequest(payload, identityFile);
  } catch (error) {
    if (error instanceof AgentRequestError) return blockAgent(error.message, stdout, stderr);
    return blockAgent(`could not sign the request (${error.message})`, stdout, stderr);
  }
  let service;
  try {
    service = typeof serviceConfig === 'function' ? serviceConfig() : serviceConfig !== undefined ? serviceConfig : readServiceConfig();
  } catch (error) {
    return blockAgent(`service configuration unreadable (${error.message})`, stdout, stderr);
  }
  if (service) {
    let response;
    try {
      response = await callService(service, 'agent.decide', { request, context: projectContext(cwd) });
    } catch (error) {
      return blockAgent(`ATP Shield unavailable (${error.message})`, stdout, stderr);
    }
    const result = response?.result;
    if (!result || ![0, 2].includes(result.exitCode) || typeof result.decision !== 'string' || typeof result.reason !== 'string') return blockAgent('malformed service response', stdout, stderr);
    return emitAgent({ ...result, agent: request.statement.did }, stdout, stderr);
  }
  let result;
  try {
    // The same check the service makes, so local mode never records a request a decider would refuse.
    const statement = await verifyAgentRequest(request);
    const settings = loadSettings(cwd);
    result = await stopAgent(decideAgent(statement, settings));
    // A decision that cannot be recorded is not given.
    await recordDecision(agentDecisionRecord(statement, result));
  } catch (error) {
    return blockAgent(error.message, stdout, stderr);
  }
  return emitAgent({ ...result, agent: request.statement.did }, stdout, stderr);
}
