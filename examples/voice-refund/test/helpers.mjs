import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesk } from '../src/desk.mjs';
import { openLedger } from '../src/ledger.mjs';
import { openRecord } from '../src/record.mjs';

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'atp-voice-refund-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function openDesk(t, overrides = {}) {
  const dir = tempDir(t);
  const ledger = openLedger(dir);
  const record = await openRecord(dir);
  const desk = createDesk({ ledger, record, ...overrides });
  const ask = (orderId, amount, callId = 'call-1') => desk.requestRefund({ callId, orderId, amount });
  return { dir, ledger, record, desk, ask };
}
