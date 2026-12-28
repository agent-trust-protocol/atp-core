'use strict';

// Agent Watch: what a recorded decision means, in plain words. Kept apart from
// the page so the wording can be tested against the reasons the guards record.
// A reason with no words here is shown as recorded; the page never guesses.
self.AtpWords = (() => {
  const kindOf = (ev) => (ev.decision === 'allow' ? 'allow' : ev.decision === 'require_approval' ? 'hold' : 'deny');
  const LABEL = { allow: 'Allowed', hold: 'Needs approval', deny: 'Denied' };
  // No prototype: a recorded value is looked up in these, and it can be any word, such as 'constructor'.
  const HOST = { __proto__: null, agent: 'your agent', 'claude-code': 'Claude Code', hermes: 'Hermes' };
  const TOOLS = {
    Read: 'Read a file', Glob: 'Look for files', Grep: 'Search in files', NotebookRead: 'Read a notebook', LS: 'List a folder',
    Write: 'Write a file', Edit: 'Edit a file', MultiEdit: 'Edit a file', NotebookEdit: 'Edit a notebook',
    Bash: 'Run a shell command', PowerShell: 'Run a shell command', WebFetch: 'Open a web page', WebSearch: 'Search the web', SendMessage: 'Send a message',
  };
  const THINGS = { __proto__: null, shell: 'shell commands', filesystem: 'file actions', network: 'network requests', credentials: 'actions that use credentials', messaging: 'messages' };
  const things = (ev) => (ev.category === 'filesystem' && ev.source === 'claude-code' && !/Edit|Write/.test(ev.action) ? 'reading files' : THINGS[ev.category] ?? 'this kind of action');
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const nameOf = (ev) => (ev.source !== 'agent' && ev.category === 'session' ? "Change Claude Code's own session" : ev.source !== 'agent' && Object.hasOwn(TOOLS, ev.action) ? TOOLS[ev.action] : ev.action);

  /** The reason code inside a recorded reason, wherever each guard puts it. */
  function codeOf(ev) {
    const raw = String(ev.reason ?? '');
    if (raw === '') return ev.decision === 'allow' ? 'allowed_by_profile' : null;
    if (/ is allow$/.test(raw)) return 'allowed_by_profile';
    const inside = /\(([^()]+)\)$/.exec(raw);
    return (inside ? inside[1] : raw).split(';')[0].trim();
  }

  /** The two refusals that come from a link to ATP Studio (experimental), whichever guard recorded them. */
  function whyStop(raw) {
    if (/stopped from ATP Studio/.test(raw)) return 'Someone stopped this machine from ATP Studio. ATP refuses every action until someone there lets it continue.';
    if (/ATP Studio did not confirm/.test(raw)) return "ATP couldn't reach ATP Studio to check whether this machine has been stopped. Until it can, only reading is allowed.";
    return null;
  }

  function whyHermes(raw) {
    if (/requires approval/.test(raw)) return /escalation is disabled/.test(raw) ? "This needed your OK, but Hermes isn't set up to ask you. So ATP said no." : "Your policy needs a person's OK for this.";
    if (/not mapped to an ATP action/.test(raw)) return 'ATP has no rule for this Hermes tool, so the answer is no.';
    if (/path is outside the configured/.test(raw)) return 'This is outside the folders you let Hermes use.';
    if (/does not permit/.test(raw)) return "Your policy doesn't allow this kind of file access.";
    if (/is denied by profile/.test(raw)) return "Your policy doesn't allow this kind of action.";
    if (/not in the allowed list/.test(raw)) return "Where this would connect isn't on your allowed list.";
    return null;
  }

  /** Why, in plain words; null when this page has no words for the code. */
  function whyOf(ev) {
    const stop = whyStop(ev.reason ?? '');
    if (stop) return stop;
    if (ev.source === 'hermes' && ev.reason) return whyHermes(ev.reason);
    if (/unrecognized hook event$/.test(ev.reason ?? '')) return "ATP couldn't read this request, so the answer is no.";
    const code = codeOf(ev) ?? '';
    const hold = kindOf(ev) === 'hold';
    const [head, detail] = code.split(': ');
    const subject = cap(things(ev));
    const verb = subject === 'Reading files' || subject === 'This kind of action' ? 'needs' : 'need';
    const mode = /^approval_unavailable_in_(\w+?)_mode$/.exec(head);
    if (mode) return `This needed your OK, but Claude Code was in ${mode[1]} mode, where it might not ask you. So ATP said no.`;
    switch (head) {
      case 'allowed_by_profile': return `Your policy allows ${things(ev)}.`;
      case 'session_tool': return "This only affects Claude Code's own session, so ATP leaves it to Claude Code.";
      case 'control_blocked': return hold ? `${subject} ${verb} a person's OK under your policy.` : `Your policy doesn't allow ${things(ev)}.`;
      case 'state_approval_required': return `${subject} ${verb} a person's OK under your policy.`;
      case 'state_restricted': return `Your policy doesn't allow ${things(ev)} at this stage of the agent's work.`;
      case 'unknown_action_type': return hold ? "Your policy has no rule for this kind of action, so it needs a person's OK." : 'Your policy has no rule for this kind of action, so the answer is no.';
      case 'unknown_profile': return "ATP couldn't find the policy it was told to use, so the answer is no.";
      case 'trust_requirement_unmet': return "Your policy needs a trust score that this agent didn't show.";
      case 'authority_requirement_unmet': return "Your policy needs proof that this agent was given the authority to do this.";
      case 'filesystem_write_not_permitted': return 'Your policy lets agents read files, not change them.';
      case 'filesystem_read_not_permitted': return "Your policy doesn't allow reading files.";
      case 'protected_path_atp_home': return "This would touch ATP's own folder, which holds your signing key and your record. Claude Code's file tools can never use it.";
      case 'protected_path_agent_identity': return "This would touch an agent's identity file, which holds its secret keys.";
      case 'protected_path_claude_settings':
      case 'protected_path_atp_settings': return 'This would change the settings that control these checks.';
      case 'destination_not_listed': return `${/^[\w.:[\]-]{1,253}$/.test(detail ?? '') ? `The address ${detail}` : 'This address'} isn't on your allowed list, so it needs your OK.`;
      case 'destination_unknown':
      case 'destination_missing':
      case 'destination_unclear': return "ATP couldn't tell where this would connect, so it needs your OK.";
      default: return null;
    }
  }

  /** Everything the panel says about one decision. */
  function explain(ev) {
    const kind = kindOf(ev);
    const host = HOST[ev.source] ?? 'the agent';
    const asked = ev.enforcement === 'ask_user' || ev.enforcement === 'escalated_to_runtime';
    const known = whyOf(ev);
    const loose = kind === 'allow' && ev.source === 'agent' ? " ATP judges the kind of action, not what's inside it." : '';
    const why = known ? known + loose : 'ATP gave a reason this page has no plain words for yet. The exact text is under Technical details.';
    const headline = kind === 'allow' ? 'ATP had no objection.'
      : asked ? `This ${ev.outcome ? 'needed' : 'needs'} your OK, so ${host} was told to ask you.`
        : kind === 'hold' ? `This needs your OK, and ${host} had no way to ask you. ATP told it to stop.`
          : `ATP told ${host} to stop.`;

    let ran;
    if (ev.outcome === 'succeeded') ran = 'Yes. Claude Code reported that it finished.';
    else if (ev.outcome === 'failed') ran = 'It started. Claude Code reported that it failed.';
    else if (ev.outcome === 'interrupted') ran = 'It started. Claude Code reported that it was interrupted.';
    else if (ev.outcome === 'undelivered') ran = "No. ATP's answer never reached Claude Code, so the action was blocked.";
    else if (ev.source === 'claude-code') ran = kind === 'allow' ? "No report yet. Claude Code's own permissions still decide." : asked ? 'No report that it ran.' : 'No report that it ran. Claude Code was told to block it.';
    else if (ev.source === 'agent') ran = kind === 'allow' ? "Not known. Your agent was told it could go ahead, and it doesn't report back." : "Not known. Your agent was told to stop, but ATP can't see what it did next.";
    else ran = `Not known. ${cap(host)} doesn't report back to ATP.`;

    let next = null;
    let command = null;
    if (kind === 'hold' && asked) next = ev.outcome ? null : `If the question is still open, answer it in ${host}.`;
    else if (kind === 'hold') {
      next = `If you want this done, do it yourself. A looser policy would allow all ${THINGS[ev.category] ?? 'actions like this'}, not only this one.`;
      command = `atp profile check ${ev.category}`;
    } else if (kind === 'deny') {
      const code = codeOf(ev) ?? '';
      if (/stopped from ATP Studio/.test(ev.reason ?? '')) next = "Ask whoever runs your ATP Studio to let this machine continue. Changing your policy won't help.";
      else if (/ATP Studio did not confirm/.test(ev.reason ?? '')) { next = 'Check that this machine can reach ATP Studio, then try again. This shows what ATP knows about the link:'; command = 'atp studio status'; }
      else if (code.startsWith('approval_unavailable')) next = 'To be asked next time, switch Claude Code to a mode that asks you, like Manual or Plan.';
      else if (code.startsWith('protected_path')) next = "There's nothing to allow here. If you didn't expect this, look at what the agent was working on.";
      else {
        next = "If your agent needs this, change its task or your policy. If you didn't expect it, look at what the agent was working on.";
        if (ev.source !== 'hermes') command = `atp profile check ${ev.source === 'agent' ? ev.category : ev.action}`;
      }
    }
    if (command && !/^[\w .-]+$/.test(command)) command = null; // never offer a command built from odd text
    return { kind, headline, why, known: known !== null, ran, next, command };
  }

  return { kindOf, LABEL, HOST, cap, nameOf, codeOf, explain };
})();
