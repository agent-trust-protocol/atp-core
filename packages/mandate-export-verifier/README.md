# Mandate export verifier (experimental)

Checks one ATP export against an attestation key you pin yourself. It reads files only: no network
call, no database, no access to the deployment that issued the bundle. It handles two kinds:

| Export | Question it answers | Format |
|---|---|---|
| Mandate authority (`atp.mandate-authority-export.v1`) | Was this action properly authorized? | [SPEC.md](./SPEC.md) |
| Audit evidence (`atp.audit-evidence-export.v1`) | Is this stretch of the audit log complete and unchanged? | [SPEC-AUDIT-EVIDENCE.md](./SPEC-AUDIT-EVIDENCE.md) |

Experimental and unpublished. Both are implementation formats, not W3C Community Group drafts.

## Use

```
npm run build
node dist/cli.js --bundle export.json --key pinned-key.json --max-status-age-ms 300000
```

`pinned-key.json` is the deployment's attestation key, obtained out of band and never taken from
the bundle:

```json
{ "id": "atk_...", "algorithm": "ML-DSA-87", "publicKey": "<base64url>" }
```

Exit code 0 means ACCEPT, 1 means REJECT, 2 means a usage or input error. The result is printed as
JSON: the verdict, every failure found, and on acceptance what was established (root issuer,
delegators, acting agent, approver, parameter sets, oldest status time).

`--purpose receipt` asks whether the recorded action happened under valid authority; a later
revocation is reported but does not undo it. The default, `--purpose new-action`, asks whether the
lineage may authorize a new action now and needs fresh ACTIVE status on every link.

`--now <ISO 8601>` replaces the clock, for checking the recorded vectors:

```
node dist/cli.js --bundle vectors/accept-ml-dsa-87.json --key vectors/pinned-attestation-key.json \
  --max-status-age-ms 60000 --now 2026-12-10T12:00:00.000Z
```

## Audit evidence

The same command; the bundle's `type` selects the check.

```
node dist/cli.js --bundle vectors/audit-evidence/accept.json \
  --key vectors/audit-evidence/pinned-attestation-key.json --tenant ten_evidence_fixture
```

`--tenant` rejects evidence from any other workspace; without it, compare the `tenantId` in the
result yourself. Repeat `--key` to also accept batches signed by a retired key. On acceptance, read
`laterEventsNotIncluded` (events that existed but are not in the bundle) and `anchorDrivers`
(`local` means no outside witness).

As a library: `verifyAuditEvidenceExport(bundle, { trustedAttestationKeys, expectedTenantId })`.

## As a library

```ts
import { verifyMandateAuthorityExport } from '@atpdeveloper/mandate-export-verifier';

const result = verifyMandateAuthorityExport(bundle, {
  trustedAttestationKeys: [pinnedKey],
  nowMs: Date.now(),
  maxStatusAgeMs: 300_000,
});
```

## Limits

Read "What acceptance does and does not establish" in each spec before relying on a verdict. In
short: a mandate bundle proves authority, approval, completion and status as of a stated time. It does
not carry the action's content, and this version does not re-evaluate mandate constraints.

## Tests

From the repository root: `npx jest --config jest.config.cjs --testPathPatterns mandate-export-verifier`.
