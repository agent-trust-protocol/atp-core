/**
 * Issuer authorization through the ToIP Trust Registry Query Protocol (TRQP),
 * as bound by the ATP Trust specification ("Authorization via TRQP").
 *
 * Question asked of the governing authority's registry:
 *   may <entity_id = credential issuer> perform <action = issue> on
 *   <resource = AtpTrustCredential>, as of <context.time = credential validFrom>?
 *
 * Only a 200 response whose body says `"authorized": true` AND echoes the same
 * entity, authority, action and resource counts as authorized. Everything else
 * (false, an error status, a malformed body, a mismatch, a timeout, a network
 * failure) is "not authorized": the check fails closed.
 *
 * Note: the TRQP response is protected by transport security only. It is not
 * covered by the credential's hybrid signatures.
 */
export interface TrqpAuthorizerOptions {
  /** Base URL of the trust registry's TRQP endpoint; `/authorization` is appended. */
  endpoint: string;
  /** The ecosystem governing authority this relying party trusts. */
  authorityId: string;
  /** Request timeout. Default 5000 ms. */
  timeoutMs?: number;
  /** Injectable for tests. Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Extra request headers (for example an Authorization header for the registry). */
  headers?: Record<string, string>;
}

export const TRQP_ACTION_ISSUE = 'issue';
export const TRQP_RESOURCE_TRUST_CREDENTIAL = 'AtpTrustCredential';

/**
 * Build the `isAuthorizedIssuer` callback used by TrustCredentialService and
 * verifyHybridTrustCredential.
 */
export function createTrqpIssuerAuthorizer(options: TrqpAuthorizerOptions) {
  if (!options.endpoint || !options.authorityId) throw new Error('TRQP endpoint and authorityId are required');
  let endpoint = options.endpoint;
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1);
  const url = `${endpoint}/authorization`;
  const doFetch = options.fetch ?? fetch;

  return async function isAuthorizedIssuer(issuerDid: string, credential?: Record<string, unknown>): Promise<boolean> {
    const query: Record<string, unknown> = {
      entity_id: issuerDid,
      authority_id: options.authorityId,
      action: TRQP_ACTION_ISSUE,
      resource: TRQP_RESOURCE_TRUST_CREDENTIAL,
    };
    if (typeof credential?.validFrom === 'string') query.context = { time: credential.validFrom };

    try {
      const response = await doFetch(url, {
        method: 'POST',
        // A redirect could move the query to another host or to plain http; treat it as a failure.
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...options.headers },
        body: JSON.stringify(query),
        signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      });
      if (!response.ok) return false;
      const body = (await response.json()) as Record<string, unknown> | null;
      return (
        body !== null &&
        typeof body === 'object' &&
        body.authorized === true &&
        body.entity_id === query.entity_id &&
        body.authority_id === query.authority_id &&
        body.action === query.action &&
        body.resource === query.resource
      );
    } catch {
      return false;
    }
  };
}
