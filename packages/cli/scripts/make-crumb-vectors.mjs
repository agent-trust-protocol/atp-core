// Writes test/vectors/crumb-trail.v1.json: one good trail and the changes a receiver must refuse.
// Uses a throwaway identity; only its public keys are written. Run by hand when the format changes.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { entryHash } from '../src/audit.mjs';

const bin = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const make = (name, tools) => {
  const home = mkdtempSync(join(tmpdir(), 'atp-vectors-'));
  const run = (args, input) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ATP_HOME: home }, cwd: home, input, encoding: 'utf8' });
  try {
    run(['identity', 'create', '--name', name]);
    tools.forEach((tool, i) => run(['guard', 'hook', 'claude-code'], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { n: i }, session_id: 'vector', tool_use_id: `t${i + 1}` })));
    return JSON.parse(run(['audit', 'crumbs']).stdout);
  } finally { rmSync(home, { recursive: true, force: true }); }
};
const trail = make('vector', ['Read', 'mcp__mail__send', 'Read']);
const other = make('other', ['Read']);
const [r1, r2, r3] = trail.records;
const edited = { ...r2, decision: 'allow' };
const cases = [
  { name: 'unchanged', ok: true, missing: 0, changes: [] },
  { name: 'newest record left out, and the receipt says so', ok: true, missing: 1, changes: [{ remove: 'records.2' }, { set: 'to', value: 2 }] },
  { name: 'a deny changed to an allow', ok: false, changes: [{ set: 'records.1.decision', value: 'allow' }] },
  { name: 'a deny changed to an allow, and hashed again', ok: false, changes: [{ set: 'records.1.decision', value: 'allow' }, { set: 'records.1.hash', value: entryHash(edited) }, { set: 'records.2.prev', value: entryHash(edited) }] },
  { name: 'a record removed from the middle', ok: false, changes: [{ remove: 'records.1' }] },
  { name: 'a record removed from the middle, and the range adjusted', ok: false, changes: [{ remove: 'records.1' }, { set: 'to', value: 2 }] },
  { name: 'two records swapped', ok: false, changes: [{ set: 'records.0', value: r2 }, { set: 'records.1', value: r1 }] },
  { name: 'the newest record left out without saying so', ok: false, changes: [{ remove: 'records.2' }] },
  { name: 'a signature taken from another record', ok: false, changes: [{ set: 'records.1.pqSig', value: r3.pqSig }] },
  { name: 'the ML-DSA-65 signature removed', ok: false, changes: [{ remove: 'records.1.pqSig' }] },
  { name: 'the trail relabelled as another identity', ok: false, changes: [{ set: 'did', value: other.did }] },
  { name: 'the records relabelled as another identity', ok: false, changes: [{ set: 'did', value: other.did }, ...[0, 1, 2].map((i) => ({ set: `records.${i}.did`, value: other.did }))] },
  { name: 'a receipt signed by another identity', ok: false, changes: [{ set: 'receipt', value: other.receipt }] },
  { name: 'a receipt with its count raised', ok: false, changes: [{ set: 'receipt.count', value: 9 }] },
  { name: 'a different format version', ok: false, changes: [{ set: 'type', value: 'atp.crumb-trail.v2' }] },
];
writeFileSync(new URL('../test/vectors/crumb-trail.v1.json', import.meta.url), `${JSON.stringify({ about: 'Shared by atp-cli and ATP Studio. See SPEC-CRUMB-TRAIL.md. Apply each case\'s changes, in order, to a copy of trail.', trail, cases }, null, 1)}\n`);
