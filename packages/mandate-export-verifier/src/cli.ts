#!/usr/bin/env node
/**
 * atp-verify-export: check one ATP export against attestation keys you pin. The bundle's `type` says
 * which kind it is: a mandate authority export, or signed audit evidence.
 *
 *   atp-verify-export --bundle evidence.json --key pinned-key.json [--key older-key.json]
 *                     [--tenant ten_...]
 *
 *   atp-verify-export --bundle export.json --key pinned-key.json [--max-status-age-ms 300000]
 *                     [--purpose new-action|receipt] [--now 2026-12-10T12:00:00.000Z]
 *
 * pinned-key.json is {"id":"atk_...","algorithm":"ML-DSA-87","publicKey":"<base64url>"}, obtained
 * out of band (never from the bundle). Repeat --key to also trust a retired key. Reads files only:
 * no network, no database.
 * --tenant (audit evidence) rejects evidence from any other workspace: one deployment key signs for
 * every workspace of the deployment, so a genuine bundle can still be someone else's.
 * --purpose new-action (default) asks whether the lineage may authorize a new action now, and
 * needs fresh ACTIVE status on every link; --purpose receipt asks whether the recorded action
 * happened under valid authority, and a later revocation does not undo it.
 * --now replaces the verifier's clock, for checking recorded test vectors; leave it out otherwise.
 * Exit 0 = ACCEPT, 1 = REJECT, 2 = usage or input error. Prints the result as JSON.
 */
import { readFileSync } from 'node:fs';
import { AUDIT_EVIDENCE_EXPORT_TYPE, verifyAuditEvidenceExport } from './audit-evidence.js';
import { isObj, isStr, type PinnedKey, verifyMandateAuthorityExport } from './verify.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Every value given for a repeatable option; undefined marks one with its value missing. */
function args(name: string): (string | undefined)[] {
  return process.argv.flatMap((a, i) => (a === name ? [process.argv[i + 1]] : []));
}

function main(): number {
  const bundlePath = arg('--bundle');
  const keyPaths = args('--key');
  const tenant = arg('--tenant');
  const maxAge = Number(arg('--max-status-age-ms') ?? 300_000);
  const nowArg = arg('--now');
  const nowMs = nowArg === undefined ? Date.now() : Date.parse(nowArg);
  const purpose = arg('--purpose') ?? 'new-action';
  if (
    !bundlePath ||
    keyPaths.length === 0 ||
    keyPaths.includes(undefined) ||
    (process.argv.includes('--tenant') && !tenant) ||
    !Number.isSafeInteger(maxAge) ||
    maxAge <= 0 ||
    !Number.isFinite(nowMs) ||
    (purpose !== 'new-action' && purpose !== 'receipt')
  ) {
    process.stderr.write(
      'usage: atp-verify-export --bundle <file> --key <file> [--key <file>] [--tenant <id>] [--purpose new-action|receipt] [--max-status-age-ms <ms>] [--now <ISO 8601>]\n',
    );
    return 2;
  }
  let bundle: unknown;
  let keys: PinnedKey[];
  try {
    bundle = JSON.parse(readFileSync(bundlePath, 'utf8'));
    keys = keyPaths.map((path) => {
      const key: unknown = JSON.parse(readFileSync(path as string, 'utf8'));
      if (!isObj(key) || !['id', 'algorithm', 'publicKey'].every((k) => isStr(key[k]))) {
        throw new Error(`${path} is not a pinned key: {"id","algorithm","publicKey"}`);
      }
      return key as unknown as PinnedKey;
    });
  } catch (error) {
    process.stderr.write(`cannot read input: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (isObj(bundle) && bundle['type'] === AUDIT_EVIDENCE_EXPORT_TYPE) {
    // Refused rather than ignored: these ask about freshness, which audit evidence does not have.
    const unused = ['--purpose', '--max-status-age-ms', '--now'].filter((o) => process.argv.includes(o));
    if (unused.length > 0) {
      process.stderr.write(`${unused.join(', ')} does not apply to audit evidence\n`);
      return 2;
    }
    const evidence = verifyAuditEvidenceExport(bundle, {
      trustedAttestationKeys: keys,
      ...(tenant === undefined ? {} : { expectedTenantId: tenant }),
    });
    process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
    return evidence.verdict === 'ACCEPT' ? 0 : 1;
  }
  if (tenant !== undefined) {
    process.stderr.write('--tenant applies to audit evidence only\n');
    return 2;
  }
  const result = verifyMandateAuthorityExport(bundle, {
    trustedAttestationKeys: keys,
    nowMs,
    maxStatusAgeMs: maxAge,
    purpose,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.verdict === 'ACCEPT' ? 0 : 1;
}

process.exitCode = main();
