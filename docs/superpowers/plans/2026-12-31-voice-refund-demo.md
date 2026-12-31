# Voice Refund Demo Implementation Plan

**Goal:** A refund desk whose refund tool runs only on an ATP `allow`, usable typed or from a voice agent.

**Architecture:** `RefundDesk` classifies a request, asks the ATP profile, writes a signed record,
then updates the ledger. An HTTP server exposes it to a voice agent; a separate loopback port shows
the decision page.

**Tech Stack:** Node 20+, `atp-profiles`, `atp-sdk`, `node:test`. No other dependencies.

**Spec:** `docs/superpowers/specs/2026-12-30-voice-refund-demo-design.md`

## Global constraints

- Published packages only; no hand-written cryptography; no secrets in source.
- Money is integer cents. Limit: 10000 cents per order. Orders: 1001 = 4000, 1002 = 400000.
- Anything other than `allow` executes nothing.
- The README discloses that the dollar limit is the demo's, not ATP's.

## Review focus

- A repeated partial refund in the same call must not pay twice (Task 2).
- Two simultaneous requests for one order must not both pass the limit (Task 2).
- The tunnel must not expose the decision page or order data (Task 3).
- An altered record found at start-up must stop the desk, not be extended (Task 1).
- Amounts such as `"40"`, `NaN`, `-1` and `40.001` must be refused (Task 2).

## Tasks

- [x] **1. Policy and signed record.** `src/policy.mjs`: `REFUND_PROFILE`, `LIMIT_CENTS`,
  `classify({ order, amountCents }) -> actionType`, `decide(actionType, state) -> { decision, reason }`.
  `src/record.mjs`: `openRecord(dir) -> { did, entries(), append(body), verify() }`,
  `verifyEntries(entries, publicKeys, did) -> { ok, reason? }`. Test: `test/record.test.mjs`.
- [x] **2. Refund desk.** `src/ledger.mjs`: `openLedger(dir)`. `src/desk.mjs`:
  `createDesk({ ledger, record, evaluate? }) -> { lookupOrder(id), requestRefund({ callId, orderId, amount }) }`
  returning `{ status: 'refunded' | 'already_refunded' | 'needs_person' | 'refused' | 'error', say }`.
  Test: `test/desk.test.mjs`.
- [x] **3. Server and decision page.** `src/server.mjs`: `startServers({ dir, secret, toolPort, pagePort })`.
  Tools need the `x-demo-secret` header; the page is on its own loopback port. Test: `test/server.test.mjs`.
- [x] **4. Typed demo, docs and CI.** `demo.mjs` runs the four moments and exits nonzero on any
  mismatch. README, voice agent prompt, workflow on Node 20 and 24. Test: `test/demo.test.mjs`.
- [ ] **5. Live call.** Needs an ElevenLabs account connected and a public HTTPS address.
