/**
 * Resolve another issuer's path-type did:atp DID Document over HTTPS and
 * verify it before anything in it is trusted (did-atp draft, w3c-cg/atp PR #15).
 *
 *   did:atp:<domain>:<p1>:…:<pN>:e1_…:pq1_…  →  https://<domain>/<p1>/…/<pN>/did.json
 *
 * A document is returned only when its id is the requested DID, both keys are
 * listed under `authentication` and match the DID's two fingerprints, and both
 * signatures verify. Anything else resolves to `undefined`, which the hybrid
 * verifier reports as ISSUER_DID_UNRESOLVED. Root DIDs carry no fingerprints
 * and are never resolved here.
 *
 * The URL comes from a credential a stranger handed us, so the fetch is
 * treated as hostile input: HTTPS only, no redirects, a size cap, a timeout,
 * and no hosts that resolve to private, loopback or link-local addresses.
 * Known limit: the address check and the fetch are separate DNS lookups, so a
 * host that changes its answer between the two is not caught here; run the
 * service with egress rules if that matters.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { parseAtpV2PathDid } from '@atp/shared';
import { type HybridPqAlgorithm, parseJsonRejectingDuplicates, verifyHybridDidDocument } from './hybrid-credential.js';

type Json = Record<string, unknown>;
export type DidFetch = (url: string, init: RequestInit) => Promise<Response>;
export type HostLookup = (hostname: string) => Promise<string[]>;

export interface DidAtpResolverOptions {
  fetch?: DidFetch;
  lookup?: HostLookup;
  timeoutMs?: number;
  /** Largest did.json accepted. A hybrid document is about 4.5 KB. Default 64 KiB. */
  maxBytes?: number;
  /** How long a verified document is reused. Default 300 s. Failures are cached for `negativeCacheSeconds`. */
  cacheSeconds?: number;
  negativeCacheSeconds?: number;
  maxCacheEntries?: number;
  now?: () => Date;
  /** Called with the DID and a stable reason whenever resolution fails. For audit logs. */
  onFailure?: (did: string, reason: string) => void;
  /** EXPERIMENTAL, PRE-STANDARD. ML-DSA parameter sets accepted on a fetched DID Document. Default ['ML-DSA-65']. */
  experimentalPqAlgorithms?: readonly HybridPqAlgorithm[];
}

/** Map a path-type did:atp to its did.json URL. Throws on anything else. */
export function didAtpToUrl(did: string): string {
  const parsed = parseAtpV2PathDid(did);
  // did:web rule: "%3A<port>" in the domain is the URL authority's port.
  const authority = parsed.domain.replace(/%3[aA]/, ':');
  const path = `/${parsed.path.join('/')}/did.json`;
  const url = new URL(`https://${authority}${path}`);
  const hostname = parsed.domain.split(/%3[aA]/)[0].toLowerCase();
  // Refuse anything URL parsing would quietly rewrite to another host or path.
  if (url.pathname !== path || url.hostname !== hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('DID does not map cleanly to an HTTPS URL');
  }
  return url.toString();
}

export function isPrivateAddress(address: string): boolean {
  const a = address.toLowerCase();
  if (isIP(a) === 4) {
    const [p, q] = a.split('.').map(Number);
    return p === 0 || p === 10 || p === 127 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254)
      || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 192 && q === 0) || (p === 198 && (q === 18 || q === 19)) || p >= 224;
  }
  if (isIP(a) === 6) {
    if (a === '::' || a === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped) return isPrivateAddress(mapped[1]);
    // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8, IPv4-mapped in hex form.
    return /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || a.startsWith('ff') || a.startsWith('::ffff:');
  }
  return true; // not an IP address at all
}

const defaultLookup: HostLookup = async (hostname) => (await dnsLookup(hostname, { all: true })).map((r) => r.address);

/**
 * GET a public HTTPS URL that an untrusted document named. Throws an Error
 * whose message is a stable reason code. Returns the body as text.
 */
export async function guardedHttpsGet(
  rawUrl: string,
  options: { fetch: DidFetch; lookup: HostLookup; timeoutMs: number; maxBytes: number; accept: string }
): Promise<string> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error('URL_INVALID'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('URL_NOT_HTTPS');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) throw new Error('HOST_NOT_PUBLIC');
  let addresses: string[];
  try { addresses = isIP(hostname) ? [hostname] : await options.lookup(hostname); } catch { throw new Error('HOST_LOOKUP_FAILED'); }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error('HOST_NOT_PUBLIC');

  let response: Response;
  try {
    response = await options.fetch(url.toString(), { method: 'GET', redirect: 'error', headers: { Accept: options.accept }, signal: AbortSignal.timeout(options.timeoutMs) });
  } catch { throw new Error('FETCH_FAILED'); }
  if (response.status !== 200) throw new Error(`HTTP_${response.status}`);
  if (Number(response.headers.get('content-length') ?? '0') > options.maxBytes) throw new Error('DOCUMENT_TOO_LARGE');
  const body = await readCapped(response, options.maxBytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { throw new Error('DOCUMENT_NOT_UTF8'); }
}

/** Read a response body in chunks and stop as soon as it passes `maxBytes`, so a missing or false Content-Length cannot exhaust memory. */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('DOCUMENT_TOO_LARGE');
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof Error && e.message === 'DOCUMENT_TOO_LARGE') throw e;
    throw new Error('FETCH_FAILED');
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

/**
 * Fetch another issuer's status list. Returns the raw text (the hybrid verifier
 * parses and verifies it, including that it is signed by the same issuer) or
 * `undefined` when it cannot be fetched, which fails verification closed.
 * Never cached: a cached list could hide a revocation.
 */
export function createStatusListFetcher(options: Pick<DidAtpResolverOptions, 'fetch' | 'lookup' | 'timeoutMs' | 'maxBytes' | 'onFailure'> = {}): (url: string) => Promise<string | undefined> {
  const fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
  return async (url) => {
    try {
      return await guardedHttpsGet(url, { fetch: fetchImpl, lookup: options.lookup ?? defaultLookup, timeoutMs: options.timeoutMs ?? 5_000, maxBytes: options.maxBytes ?? 1024 * 1024, accept: 'application/vc+json, application/json' });
    } catch (e) {
      options.onFailure?.(url, e instanceof Error ? e.message : 'UNKNOWN');
      return undefined;
    }
  };
}

export function createDidAtpResolver(options: DidAtpResolverOptions = {}): (did: string) => Promise<Json | undefined> {
  const fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxBytes = options.maxBytes ?? 64 * 1024;
  const ttlMs = (options.cacheSeconds ?? 300) * 1000;
  const negativeTtlMs = (options.negativeCacheSeconds ?? 30) * 1000;
  const maxEntries = options.maxCacheEntries ?? 500;
  const now = options.now ?? (() => new Date());
  const cache = new Map<string, { document: Json | undefined; expiresAtMs: number }>();

  async function resolveOnce(did: string): Promise<Json> {
    let url: string;
    try { url = didAtpToUrl(did); } catch { throw new Error('INVALID_DID'); }
    const text = await guardedHttpsGet(url, { fetch: fetchImpl, lookup, timeoutMs, maxBytes, accept: 'application/did+json, application/json' });
    let document: unknown;
    try { document = parseJsonRejectingDuplicates(text); } catch { throw new Error('DOCUMENT_NOT_JSON'); }
    const result = await verifyHybridDidDocument(document, did, now(), options.experimentalPqAlgorithms ? { experimentalPqAlgorithms: options.experimentalPqAlgorithms } : {});
    if (!result.valid) throw new Error(`DOCUMENT_REJECTED_${result.code}`);
    return document as Json;
  }

  return async (did: string) => {
    const nowMs = now().getTime();
    const hit = cache.get(did);
    if (hit && hit.expiresAtMs > nowMs) return hit.document;
    let document: Json | undefined;
    try {
      document = await resolveOnce(did);
    } catch (e) {
      options.onFailure?.(did, e instanceof Error ? e.message : 'UNKNOWN');
    }
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value as string);
    cache.delete(did);
    cache.set(did, { document, expiresAtMs: nowMs + (document ? ttlMs : negativeTtlMs) });
    return document;
  };
}
