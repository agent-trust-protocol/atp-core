# Mandate export verifier (experimental)

Checks one ATP **mandate authority export** (`atp.mandate-authority-export.v1`) against an
attestation key you pin yourself. It reads files only: no network call, no database, no access to
the deployment that issued the bundle.

Experimental and unpublished. The format is described in [SPEC.md](./SPEC.md); it is an
implementation format, not a W3C Community Group draft.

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

Read "What acceptance does and does not establish" in the spec before relying on a verdict. In
short: the bundle proves authority, approval, completion and status as of a stated time. It does
not carry the action's content, and this version does not re-evaluate mandate constraints.

## Tests

From the repository root: `npx jest --config jest.config.cjs --testPathPatterns mandate-export-verifier`.
