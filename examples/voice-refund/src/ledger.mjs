// Sample orders in a local file. No payment provider is involved.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SAMPLE_ORDERS = [
  { id: '1001', item: 'Ceramic lamp', totalCents: 4_000, refundedCents: 0, refunds: [] },
  { id: '1002', item: 'Office furniture set', totalCents: 400_000, refundedCents: 0, refunds: [] },
];

export function openLedger(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'orders.json');
  const save = (orders) => {
    writeFileSync(`${file}.tmp`, `${JSON.stringify(orders, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  if (!existsSync(file)) save(SAMPLE_ORDERS);
  let orders = JSON.parse(readFileSync(file, 'utf8'));

  return {
    all: () => structuredClone(orders),
    get: (id) => structuredClone(orders.find((order) => order.id === id)),
    refund(id, amountCents, callId) {
      const next = structuredClone(orders);
      const order = next.find((candidate) => candidate.id === id);
      if (!order || order.refundedCents + amountCents > order.totalCents) throw new Error(`Refund does not fit order ${id}`);
      order.refundedCents += amountCents;
      order.refunds.push({ callId, amountCents });
      save(next);
      orders = next;
    },
  };
}
