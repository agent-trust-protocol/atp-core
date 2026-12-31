// What the refund desk may do. This file is the only place that says so.
import { evaluateActionWithProfile } from 'atp-profiles';

/** The most this demo refunds on one order without a person. The demo applies it; ATP has no amount field. */
export const LIMIT_CENTS = 10_000;

export const REFUND_PROFILE = {
  id: 'voice-refund-desk',
  name: 'Voice refund desk',
  description: 'Refunds within the limit run. Larger ones wait for a person. Everything else is denied.',
  version: '1.0.0',
  runtime_targets: ['custom'],
  controls: {
    shell: { allowed: false },
    filesystem: { allowed: false, modes: [] },
    network: { allowed: false },
    credentials: { allowed: false },
    messaging: { allowed: false },
  },
  state_policies: {
    on_call: {
      allowed_tools: ['refund.within_limit'],
      require_approval_for: ['refund.over_limit'],
      restricted_tools: ['refund.exceeds_order'],
    },
  },
  unknown_action: 'deny',
};

/** Name the action. Earlier refunds on the order count, so splitting a refund does not avoid the limit. */
export function classify({ order, amountCents }) {
  const total = order.refundedCents + amountCents;
  if (total > order.totalCents) return 'refund.exceeds_order';
  return total > LIMIT_CENTS ? 'refund.over_limit' : 'refund.within_limit';
}

/** Ask ATP what the action may do. */
export function decide(actionType, state) {
  return evaluateActionWithProfile(REFUND_PROFILE, { actionType, state });
}
