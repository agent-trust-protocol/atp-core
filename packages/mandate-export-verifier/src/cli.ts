#!/usr/bin/env node
/**
 * atp-verify-export: check one mandate authority export against a pinned attestation key.
 *
 *   atp-verify-export --bundle export.json --key pinned-key.json [--max-status-age-ms 300000]
 *                     [--purpose new-action|receipt] [--now 2026-12-10T12:00:00.000Z]
 *
 * pinned-key.json is {"id":"atk_...","algorithm":"ML-DSA-87","publicKey":"<base64url>"}, obtained
 * out of band (never from the bundle). Reads files only: no network, no database.
 * --purpose new-action (default) asks whether the lineage may authorize a new action now, and
 * needs fresh ACTIVE status on every link; --purpose receipt asks whether the recorded action
 * happened under valid authority, and a later revocation does not undo it.
 * --now replaces the verifier's clock, for checking recorded test vectors; leave it out otherwise.
 * Exit 0 = ACCEPT, 1 = REJECT, 2 = usage or input error. Prints the result as JSON.
 */
import { readFileSync } from 'node:fs';
import { type PinnedKey, verifyMandateAuthorityExport } from './verify.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function main(): number {
  const bundlePath = arg('--bundle');
  const keyPath = arg('--key');
  const maxAge = Number(arg('--max-status-age-ms') ?? 300_000);
  const nowArg = arg('--now');
  const nowMs = nowArg === undefined ? Date.now() : Date.parse(nowArg);
  const purpose = arg('--purpose') ?? 'new-action';
  if (
    !bundlePath ||
    !keyPath ||
    !Number.isSafeInteger(maxAge) ||
    maxAge <= 0 ||
    !Number.isFinite(nowMs) ||
    (purpose !== 'new-action' && purpose !== 'receipt')
  ) {
    process.stderr.write(
      'usage: atp-verify-export --bundle <file> --key <file> [--purpose new-action|receipt] [--max-status-age-ms <ms>] [--now <ISO 8601>]\n',
    );
    return 2;
  }
  let bundle: unknown;
  let key: PinnedKey;
  try {
    bundle = JSON.parse(readFileSync(bundlePath, 'utf8'));
    key = JSON.parse(readFileSync(keyPath, 'utf8')) as PinnedKey;
  } catch (error) {
    process.stderr.write(`cannot read input: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const result = verifyMandateAuthorityExport(bundle, {
    trustedAttestationKeys: [key],
    nowMs,
    maxStatusAgeMs: maxAge,
    purpose,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.verdict === 'ACCEPT' ? 0 : 1;
}

process.exitCode = main();
