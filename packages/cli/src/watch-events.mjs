// What Agent Watch shows of an audit record. Only these fields leave the
// trail: no signatures, keys, input hashes or session ids, and every value is
// a short string, so the page renders text it can't be tricked into treating
// as markup or code. An agent chooses its own action names, so characters that
// would hide or reorder what a person reads are spelled out.
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { paths } from './home.mjs';
import { plainText } from './plain-text.mjs';

const text = (value, max = 160) => (typeof value === 'string' ? plainText(value.slice(0, max)) : null);

/** The agent's own name, from its did:atp path (did:atp:<domain>:<path...>:e1_..:pq1_..). */
export function agentName(did) {
  if (typeof did !== 'string') return null;
  const parts = did.split(':');
  return parts.length >= 6 ? parts.slice(3, -2).join('/') : null;
}

const READS_LIKE_A_RUNTIME = /c[li1]aude|hermes|[^A-Za-z0-9._/-]/i;

/**
 * The name to show. An agent you wrote can call itself anything, so its name says whose it is when it
 * reads like a known runtime's, or uses a character that a did:atp name can't hold, such as a look-alike letter.
 */
function shownName(record, agent) {
  const name = agentName(agent);
  if (name === null) return record.source === 'claude-code' ? 'Claude Code' : record.source === 'hermes' ? 'Hermes' : null;
  return record.source === 'agent' && READS_LIKE_A_RUNTIME.test(name) ? `${name} (your own agent)` : name;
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
    agentName: shownName(record, agent),
    action,
    category: text(record.actionType) ?? text(record.category),
    decision: text(record.decision, 40),
    enforcement: text(record.enforcement, 40),
    reason: text(record.reason, 400),
    profile: text(record.profile, 60),
    custody: record.custody === 'service' ? 'service' : 'local',
    signedBy: text(record.did, 512),
    // Whether the record carries a signature at all. It is not a check of that signature.
    signed: typeof record.sig === 'string' && record.sig !== '',
  };
}

const OUTCOMES = new Set(['succeeded', 'failed', 'interrupted']);

/**
 * What the trail later says about a decision: the outcome the runtime
 * reported, or 'undelivered' when the answer never reached the runtime (it
 * then blocked the call). Null for any other record.
 */
function laterReport(record) {
  if (!record || typeof record !== 'object' || typeof record.toolUseId !== 'string') return null;
  if (record.kind === 'undelivered') return { toolUseId: record.toolUseId, outcome: 'undelivered' };
  if (record.kind === 'outcome' && OUTCOMES.has(record.outcome)) return { toolUseId: record.toolUseId, outcome: record.outcome };
  return null;
}

/** Turns trail records into watch events and attaches later reports to the decision they belong to. */
function eventCollector(limit) {
  let events = [];
  let dropped = false;
  let reports = []; // the latest reports, for a page whose newest decisions no longer include theirs
  const byToolUse = new Map();
  return {
    add(record) {
      const report = laterReport(record);
      if (report) {
        const event = byToolUse.get(report.toolUseId);
        if (event) {
          event.outcome = report.outcome;
          reports = [...reports.slice(-99), { id: event.id, outcome: report.outcome }];
        }
        return null;
      }
      const event = watchEvent(record);
      if (!event) return null;
      event.outcome = null;
      events.push(event);
      if (typeof record.toolUseId === 'string') byToolUse.set(record.toolUseId, event);
      if (events.length > limit) dropped = true;
      if (events.length > limit * 2) {
        events = events.slice(-limit);
        const kept = new Set(events);
        for (const [id, held] of byToolUse) if (!kept.has(held)) byToolUse.delete(id);
      }
      return event;
    },
    list: () => events.slice(-limit),
    reports: () => reports,
    dropped: () => dropped,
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
  const collector = eventCollector(limit);
  for (const record of recentRecords(options)) if (keep(record)) collector.add(record);
  return collector.list();
}

const dayOf = (time) => {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? null : date.toDateString();
};

/**
 * Follows this ATP home's audit trail for Agent Watch. The first read goes
 * through the whole file, so the counts cover all of it; each later read takes
 * only what was added since. A trail that was replaced or cut is read again
 * from the start. Counting records is not checking them: see verifyAudit.
 */
export function followTrail({ file = paths.audit, keep = 5000, blockBytes = 1024 * 1024 } = {}) {
  let path; let inode; let offset; let rest; let collector; let total; let unsigned; let days;
  const restart = () => { inode = null; offset = 0; rest = Buffer.alloc(0); collector = eventCollector(keep); total = 0; unsigned = 0; days = new Map(); };
  restart();
  const take = (line) => {
    if (line.length === 0) return;
    total += 1;
    let record;
    try { record = JSON.parse(line.toString('utf8')); } catch { unsigned += 1; return; }
    if (!record || typeof record !== 'object' || typeof record.sig !== 'string' || record.sig === '') unsigned += 1;
    const event = collector.add(record);
    const day = event && dayOf(event.time);
    if (!day) return;
    const counts = days.get(day) ?? { allow: 0, require_approval: 0, deny: 0 };
    counts[event.decision === 'allow' || event.decision === 'require_approval' ? event.decision : 'deny'] += 1;
    days.set(day, counts);
  };
  return {
    /**
     * Read what is new. Returns the events kept (newest last), whether older ones
     * were let go, the latest reports on any of them, today's counts, and the
     * size of the trail.
     */
    read(now = Date.now()) {
      const current = file();
      if (current !== path) { restart(); path = current; }
      if (!existsSync(path)) restart();
      else {
        const stat = statSync(path);
        if (inode !== null && (stat.ino !== inode || stat.size < offset)) restart();
        inode = stat.ino;
        if (stat.size > offset) {
          const fd = openSync(path, 'r');
          try {
            const block = Buffer.alloc(blockBytes);
            for (;;) {
              const got = readSync(fd, block, 0, block.length, offset);
              if (got === 0) break;
              offset += got;
              let data = Buffer.concat([rest, block.subarray(0, got)]);
              for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a)) {
                take(data.subarray(0, end));
                data = data.subarray(end + 1);
              }
              rest = Buffer.from(data);
            }
          } finally {
            closeSync(fd);
          }
        }
      }
      return {
        events: collector.list(),
        dropped: collector.dropped(),
        reports: collector.reports(),
        today: days.get(dayOf(now)) ?? { allow: 0, require_approval: 0, deny: 0 },
        trail: { total, unsigned },
      };
    },
  };
}
