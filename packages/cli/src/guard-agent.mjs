// ATP guard for your own agent: `atp guard hook agent --identity <file>`.
//
// An agent (for example one made with create-atp-agent) asks before it acts:
// it runs this command with one JSON line on stdin naming the action, and
// acts only on exit code 0. The agent is named by its own did:atp, the one in
// its identity.json, and every request is signed with that identity's
// Ed25519 and ML-DSA-65 keys. Whoever decides checks the signatures against
// the keys the DID names, so a record can only name a DID whose keys signed
// the request:
//   - local mode: the ATP home's policy decides, and the decision goes to the
//     ATP home's audit trail, signed by the ATP home's identity;
//   - ATP Shield (service mode): the hook only signs and forwards; the service
//     decides with its own policy and records under its own key.
// Either way the record carries `agent: <did>`, which is what Agent Watch
// shows.
//
// This is cooperative: the agent's host must call it before acting and honor
// the answer. Claude Code and Hermes are guarded by hooks their runtime runs;
// an agent you write is guarded only where your code asks.
import { statSync } from 'node:fs';
import { BUILTIN_PROFILES, evaluateActionWithProfile } from 'atp-profiles';
import { canonical } from './canonical.mjs';
import { digestOf } from './audit.mjs';
import { didNamesKeys, IdentityError, loadIdentity, signWithIdentity, verifyIdentitySignature, verifyPqSignature } from './identity.mjs';

export const AGENT_MARKER = 'guard hook agent';
export const AGENT_PROOF_PURPOSE = 'atp-agent-decide/1';
/** How far a request's time may be from the decider's clock. */
export const AGENT_PROOF_WINDOW_MS = 5 * 60 * 1000;
const STATES = new Set(['planning', 'executing', 'communicating', 'completed']);
const RANK = Object.freeze({ allow: 0, require_approval: 1, deny: 2 });
const ACTION_TYPE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_NAME = 120;

export class AgentRequestError extends Error {}

/** Check the JSON an agent sent: `{ actionType, state?, name?, input? }`. */
export function checkAgentPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new AgentRequestError('input must be a JSON object');
  if (typeof payload.actionType !== 'string' || !ACTION_TYPE.test(payload.actionType)) throw new AgentRequestError('actionType must be an ATP action category such as filesystem, shell or network');
  if (payload.state !== undefined && !STATES.has(payload.state)) throw new AgentRequestError(`state must be one of ${[...STATES].join(', ')}`);
  if (payload.name !== undefined && (typeof payload.name !== 'string' || payload.name.length === 0 || payload.name.length > MAX_NAME)) throw new AgentRequestError(`name must be a string of 1 to ${MAX_NAME} characters`);
}

/**
 * Load an agent's identity file. It holds the agent's secret keys, so on
 * POSIX systems a file other accounts can read is refused, and the identity
 * must have an ML-DSA-65 key: every agent request is signed with both keys.
 */
export function loadAgentIdentity(file) {
  if (typeof file !== 'string' || file === '') throw new AgentRequestError('no agent identity; pass --identity <path to the agent\'s identity.json>');
  let mode;
  try {
    mode = statSync(file).mode & 0o777;
  } catch (error) {
    throw new AgentRequestError(`agent identity ${file}: ${error.code ?? error.message}`);
  }
  if (process.platform !== 'win32' && (mode & 0o077) !== 0) throw new AgentRequestError(`agent identity ${file} holds secret keys but other accounts can read it (mode 0${mode.toString(8)}); run: chmod 600 ${file}`);
  let identity;
  try {
    identity = loadIdentity(file);
  } catch (error) {
    if (error instanceof IdentityError || error instanceof SyntaxError) throw new AgentRequestError(`agent identity ${file}: ${error.message}`);
    throw error;
  }
  if (!identity) throw new AgentRequestError(`agent identity ${file}: not found`);
  if (!identity.mlDsa65?.secretKey) throw new AgentRequestError(`agent identity ${file} has no ML-DSA-65 key; agent requests are signed with Ed25519 and ML-DSA-65`);
  return identity;
}

/**
 * The signed request for one action: what was asked, by which DID, when,
 * and the two signatures over the canonical text of all of that.
 */
export async function signAgentRequest(payload, identityFile, now = Date.now()) {
  checkAgentPayload(payload);
  const identity = loadAgentIdentity(identityFile);
  const statement = {
    purpose: AGENT_PROOF_PURPOSE,
    did: identity.did,
    actionType: payload.actionType,
    state: payload.state,
    name: payload.name,
    // What the action would do, as a hash: the input may hold secrets and is never sent or stored.
    inputHash: payload.input !== undefined && payload.input !== null ? digestOf(payload.input) : undefined,
    ts: new Date(now).toISOString(),
  };
  const signed = await signWithIdentity(canonical(statement), identityFile);
  return { statement, proof: { signer: signed.signer, sig: signed.sig, pqSigner: signed.pqSigner, pqSig: signed.pqSig } };
}

const optionalString = (value, name) => {
  if (value !== undefined && typeof value !== 'string') throw new AgentRequestError(`${name} must be a string`);
};

/**
 * Check a signed request as a decider must: well formed, recent, both keys
 * named by the DID, both signatures valid over the statement. Returns the
 * statement; throws AgentRequestError otherwise.
 */
export async function verifyAgentRequest(request, now = Date.now()) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new AgentRequestError('request must be an object');
  const { statement, proof } = request;
  if (!statement || typeof statement !== 'object' || Array.isArray(statement)) throw new AgentRequestError('request.statement must be an object');
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) throw new AgentRequestError('request.proof must be an object');
  const known = new Set(['purpose', 'did', 'actionType', 'state', 'name', 'inputHash', 'ts']);
  for (const key of Object.keys(statement)) if (!known.has(key)) throw new AgentRequestError(`request.statement has an unknown field ${key}`);
  if (statement.purpose !== AGENT_PROOF_PURPOSE) throw new AgentRequestError(`request.statement.purpose must be ${AGENT_PROOF_PURPOSE}`);
  if (typeof statement.did !== 'string' || !statement.did.startsWith('did:atp:')) throw new AgentRequestError('request.statement.did must be a did:atp');
  checkAgentPayload({ actionType: statement.actionType, state: statement.state, name: statement.name });
  optionalString(statement.inputHash, 'request.statement.inputHash');
  const at = typeof statement.ts === 'string' ? Date.parse(statement.ts) : NaN;
  if (!Number.isFinite(at)) throw new AgentRequestError('request.statement.ts must be a time');
  if (Math.abs(now - at) > AGENT_PROOF_WINDOW_MS) throw new AgentRequestError('request is too old or from the future; check the clock');
  for (const field of ['signer', 'sig', 'pqSigner', 'pqSig']) {
    if (typeof proof[field] !== 'string' || proof[field] === '') throw new AgentRequestError(`request.proof.${field} must be a string`);
  }
  if (!didNamesKeys(statement.did, proof.signer, proof.pqSigner)) throw new AgentRequestError('the request was not signed with the keys its DID names');
  const text = canonical(statement);
  let classical = false;
  try {
    classical = await verifyIdentitySignature(text, proof.signer, proof.sig);
  } catch {
    classical = false;
  }
  if (!classical || !verifyPqSignature(text, proof.pqSigner, proof.pqSig)) throw new AgentRequestError('the request signature does not verify');
  return statement;
}

function evaluate(statement, layer) {
  const result = evaluateActionWithProfile(BUILTIN_PROFILES[layer.profile], { actionType: statement.actionType, state: statement.state ?? layer.state });
  return { decision: result.decision, reason: result.reason ?? (result.decision === 'allow' ? 'allowed_by_profile' : 'not_allowed'), profile: layer.profile };
}

/**
 * Decide a verified statement with ATP settings: the trusted layer, tightened
 * but never loosened by a project layer. An agent has no one to ask, so
 * anything short of allow blocks (exit code 2).
 */
export function decideAgent(statement, settings) {
  const trusted = evaluate(statement, settings);
  const project = settings.project ? evaluate(statement, settings.project) : null;
  const winner = project && RANK[project.decision] > RANK[trusted.decision] ? { ...project, projectProfile: true } : trusted;
  const reason = winner.decision === 'require_approval' ? `${winner.reason}; approval required and this hook has no one to ask, so the action is blocked` : winner.reason;
  return { decision: winner.decision, reason, profile: settings.profile, projectProfile: winner.projectProfile === true, exitCode: winner.decision === 'allow' ? 0 : 2 };
}

/** The audit record for one agent decision (shared with the ATP service). */
export function agentDecisionRecord(statement, result) {
  return {
    kind: 'decision',
    source: 'agent',
    agent: statement.did,
    agentProof: 'Ed25519+ML-DSA-65',
    actionType: statement.actionType,
    name: statement.name,
    inputHash: statement.inputHash,
    state: statement.state,
    requestTs: statement.ts,
    decision: result.decision,
    enforcement: result.decision === 'allow' ? 'allowed' : 'blocked',
    reason: result.reason,
    profile: result.profile,
    ...(result.projectProfile ? { projectProfile: true } : {}),
  };
}
