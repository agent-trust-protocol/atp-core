'use strict';

// The line between Agent Watch and the chat it sits in. An agent runs the chat,
// so whatever reaches it can steer it. What Ask sends is built here from fixed
// words and a record ID. A name that an agent wrote never crosses, not even
// when a person presses Ask.
self.AtpBoundary = (() => {
  const VERDICT = { allow: 'allowed', require_approval: 'needs approval', deny: 'denied' };
  const KIND = { shell: 'a shell command', filesystem: 'a file action', network: 'a network request', credentials: 'use of credentials', messaging: 'a message', payments: 'a payment', session: "Claude Code's own session" };
  const WHO = { agent: 'one of my own agents', 'claude-code': 'Claude Code', hermes: 'Hermes' };
  const REASONS = new Set(['allowed_by_profile', 'session_tool', 'control_blocked', 'state_approval_required', 'state_restricted', 'unknown_action_type', 'unknown_profile', 'trust_requirement_unmet', 'authority_requirement_unmet', 'filesystem_write_not_permitted', 'filesystem_read_not_permitted', 'protected_path_atp_home', 'protected_path_agent_identity', 'protected_path_claude_settings', 'protected_path_atp_settings', 'destination_not_listed', 'destination_unknown', 'destination_missing', 'destination_unclear', 'approval_unavailable_in_auto_mode', 'approval_unavailable_in_dontAsk_mode', 'approval_unavailable_in_bypassPermissions_mode']);
  const pick = (table, key, other) => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : other);

  /** The reason's code when it is one ATP itself defines; null for anything else. */
  function reasonOf(code) {
    const head = String(code ?? '').split(':')[0].trim();
    return REASONS.has(head) ? head : null;
  }

  /** What Ask puts in the chat. */
  function question(ev, code) {
    const id = /^[0-9a-f]{16}$/.test(ev.id ?? '') ? ev.id : 'with no ID';
    const reason = reasonOf(code);
    return `Explain ATP decision ${id}: ${pick(VERDICT, ev.decision, 'denied')}, for ${pick(KIND, ev.category, 'another kind of action')}, asked by ${pick(WHO, ev.source, 'an agent')}${reason ? `, reason ${reason}` : ''}. Only explain it. Don't run anything or change my policy.`;
  }
  return { question, reasonOf };
})();
