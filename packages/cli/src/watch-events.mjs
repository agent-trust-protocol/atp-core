// What Agent Watch shows of an audit record. Only these fields leave the
// trail: no signatures, keys, input hashes or session ids, and every value is
// a short string, so the page renders text it can't be tricked into treating
// as markup or code.
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { paths } from './home.mjs';

const text = (value, max = 160) => (typeof value === 'string' ? value.slice(0, max) : null);

/** The agent's own name, from its did:atp path (did:atp:<domain>:<path...>:e1_..:pq1_..). */
export function agentName(did) {
  if (typeof did !== 'string') return null;
  const parts = did.split(':');
  return parts.length >= 6 ? parts.slice(3, -2).join('/') : null;
}

/** One decision record, as Agent Watch shows it; null for records that are not decisions. */
export function watchEvent(record) {
  if (!record || typeof record !== 'object' || record.kind !== 'decision') return null;
  const agent = text(record.agent, 512);
  const action = text(record.name) ?? text(record.actionType) ?? text(record.tool) ?? text(record.category) ?? 'action';
  return {
    id: text(record.hash, 16) ?? text(record.ts) ?? 'record',
    time: text(record.ts, 40),
    source: text(record.source, 40),
    agent,
    agentName: agentName(agent) ?? (record.source === 'claude-code' ? 'Claude Code' : record.source === 'hermes' ? 'Hermes' : null),
    action,
    category: text(record.actionType) ?? text(record.category),
    decision: text(record.decision, 40),
    enforcement: text(record.enforcement, 40),
    reason: text(record.reason, 400),
    profile: text(record.profile, 60),
    custody: record.custody === 'service' ? 'service' : 'local',
    signedBy: text(record.did, 512),
  };
}

/**
 * The last records of this ATP home's audit trail, newest last, reading at
 * most `maxBytes` from the end of the file so a long trail costs no more to
 * watch than a short one. A torn or unreadable line is skipped.
 */
export function recentRecords({ maxBytes = 512 * 1024, file = paths.audit() } = {}) {
  if (!existsSync(file)) return [];
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    let lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines = lines.slice(1); // the first line is cut part-way
    return lines.filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } finally {
    closeSync(fd);
  }
}

/** The newest `limit` decision records that pass `keep`, as Agent Watch events. */
export function recentEvents({ limit = 50, keep = () => true, ...options } = {}) {
  return recentRecords(options).filter(keep).map(watchEvent).filter(Boolean).slice(-limit);
}
