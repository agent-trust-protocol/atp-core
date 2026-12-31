// The refund tool. A refund runs only when ATP answers "allow" and that answer is already on record.
import { classify, decide } from './policy.mjs';

const MAX_CENTS = 100_000_000;
const refused = (say) => ({ status: 'refused', say });

function toCents(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return undefined;
  const cents = Math.round(amount * 100);
  return cents <= MAX_CENTS && Math.abs(amount * 100 - cents) < 1e-6 ? cents : undefined;
}

export function createDesk({ ledger, record, evaluate = decide }) {
  let queue = Promise.resolve();

  async function handle({ callId, orderId, amount }) {
    if (typeof callId !== 'string' || !callId || callId.length > 200) return refused('I could not identify this call, so I cannot issue a refund.');
    const amountCents = toCents(amount);
    if (amountCents === undefined) return refused('I need a valid refund amount in dollars and cents.');
    const order = typeof orderId === 'string' ? ledger.get(orderId) : undefined;
    if (!order) return refused('I could not find that order.');
    if (order.refunds.some((done) => done.callId === callId && done.amountCents === amountCents))
      return { status: 'already_refunded', say: 'That refund has already been issued on this call.' };

    const action = classify({ order, amountCents });
    const answer = evaluate(action, 'on_call');
    const known = ['allow', 'deny', 'require_approval'].includes(answer?.decision);
    const decision = known ? answer.decision : 'deny';
    const reason = known ? answer.reason ?? 'allowed_by_policy' : 'unexpected_answer';
    const facts = { action, orderId: order.id, amountCents };
    await record.append({ kind: 'decision', ...facts, decision, reason });

    if (decision === 'require_approval') return { status: 'needs_person', say: 'I cannot issue that refund. It needs a person to approve it, and I cannot take approval over the phone.' };
    if (decision !== 'allow') return refused('I cannot issue that refund. It is not permitted for this order.');

    ledger.refund(order.id, amountCents, callId);
    try {
      await record.append({ kind: 'outcome', ...facts, outcome: 'refunded' });
    } catch (error) {
      // The money has moved, so say so. The page shows the missing outcome.
      console.error('Refund issued, but its outcome could not be recorded:', error);
    }
    return { status: 'refunded', say: 'That refund has been issued.' };
  }

  return {
    lookupOrder(id) {
      const order = typeof id === 'string' ? ledger.get(id) : undefined;
      if (!order) return { status: 'not_found', say: 'I could not find that order.' };
      return { status: 'found', order_id: order.id, item: order.item, total: order.totalCents / 100, already_refunded: order.refundedCents / 100 };
    },
    /** One request at a time, so two cannot both fit under the limit. */
    requestRefund(request) {
      const result = queue.then(() => handle(request ?? {})).catch((error) => {
        console.error('Refund not issued:', error);
        return { status: 'error', say: 'Something went wrong, so I have not issued a refund.' };
      });
      queue = result;
      return result;
    },
  };
}
