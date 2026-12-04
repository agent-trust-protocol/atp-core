/**
 * TLS settings for PostgreSQL connections.
 *
 * When TLS is on, the server's certificate IS verified by default: the chain
 * must lead to a trusted certificate authority and the certificate must name
 * the host being connected to. Encryption alone does not stop an attacker who
 * can sit between a service and its database from impersonating the database;
 * verification does.
 *
 * Settings (environment):
 *   ATP_DB_TLS_CA_FILE   Path to a PEM file with the certificate authority (or
 *                        bundle) that signed the database's certificate. Use it
 *                        for a private or provider CA. Node's own
 *                        NODE_EXTRA_CA_CERTS works as well.
 *   ATP_DB_TLS_VERIFY    "true" (default) or "false". "false" keeps the
 *                        connection encrypted but skips verification. It exists
 *                        so a deployment that has not yet been given its CA can
 *                        keep connecting while that is arranged. It is logged
 *                        on every start and should not stay set.
 *
 * Any other value for ATP_DB_TLS_VERIFY, or a CA file that cannot be read,
 * throws: a typo must not silently change whether the database is verified.
 */
import { readFileSync } from 'fs';

export interface DatabaseTlsOptions {
  rejectUnauthorized: boolean;
  ca?: string;
}

type Env = Record<string, string | undefined>;

let warnedUnverified = false;

/** For tests only: lets the one-time warning be observed again. */
export function resetDatabaseTlsWarningForTests(): void {
  warnedUnverified = false;
}

/**
 * @param enabled whether this connection uses TLS at all (the caller's existing `ssl` flag)
 * @returns `false` when TLS is off, otherwise the options to pass to `pg` as `ssl`
 */
export function resolveDatabaseTls(enabled: boolean | undefined, env: Env = process.env): DatabaseTlsOptions | false {
  if (!enabled) return false;

  const verifySetting = env.ATP_DB_TLS_VERIFY;
  if (verifySetting !== undefined && verifySetting !== 'true' && verifySetting !== 'false') {
    throw new Error('ATP_DB_TLS_VERIFY must be "true" or "false"');
  }
  const verify = verifySetting !== 'false';

  const options: DatabaseTlsOptions = { rejectUnauthorized: verify };

  const caFile = env.ATP_DB_TLS_CA_FILE;
  if (caFile !== undefined && caFile !== '') {
    let pem: string;
    try {
      pem = readFileSync(caFile, 'utf8');
    } catch (error) {
      throw new Error(`ATP_DB_TLS_CA_FILE could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
      throw new Error('ATP_DB_TLS_CA_FILE does not contain a PEM certificate');
    }
    options.ca = pem;
  }

  if (!verify && !warnedUnverified) {
    warnedUnverified = true;
    console.warn(
      'SECURITY WARNING: ATP_DB_TLS_VERIFY=false. Database connections are encrypted but the server certificate ' +
        'is NOT verified, so the database could be impersonated. Supply the CA (ATP_DB_TLS_CA_FILE or ' +
        'NODE_EXTRA_CA_CERTS) and remove this setting.'
    );
  }
  return options;
}
