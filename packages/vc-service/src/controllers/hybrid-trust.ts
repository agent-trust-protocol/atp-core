/**
 * Authenticated HTTP endpoints for hybrid trust credentials (w3c-cg/atp PR #15).
 *
 *   POST /vc/trust/issue    scope trust:issue    issue a hybrid-secured AtpTrustCredential
 *   POST /vc/trust/verify   scope trust:verify   verify a presented credential
 *   POST /vc/trust/revoke   scope trust:revoke   set the credential's revocation bit
 *   GET  /vc/trust/status/:listName   public     the issuer's hybrid-secured status list
 *   GET  /vc/trust/issuer             public     the issuer's public DID Document
 *
 * Differences from the legacy /vc/* routes, all deliberate:
 *   - every mutating or verifying route requires a service token with the right scope;
 *   - the issuer's private keys are held by this service and never appear in a request;
 *   - issuance must name where its claims came from (see `claimsSource`): a
 *     fresh trust evaluation or the issuer's authoritative records. Copying
 *     claims out of an older credential is not an accepted source, because the
 *     older single-key signatures never covered those claims.
 *
 * The two GET routes are public on purpose: a status list and a DID Document
 * are public, self-authenticating documents that any relying party must be
 * able to fetch.
 */
import { Router, type Request, type Response, type RequestHandler } from 'express';
import { z } from 'zod';
import { requireServiceAuth } from '@atp/shared';
import { rateLimit } from 'express-rate-limit';
import { TrustCredentialService, DEFAULT_STATUS_LIST_TTL_SECONDS, type HybridTrustConfig } from '../services/trust-credential.js';
import type { HybridIssuerKeys, HybridIssuerSigner, HybridPqAlgorithm } from '../services/hybrid-credential.js';
import type { HybridTrustStore } from '../services/hybrid-trust-store.js';

export const TRUST_SCOPE_ISSUE = 'trust:issue';
export const TRUST_SCOPE_VERIFY = 'trust:verify';
export const TRUST_SCOPE_REVOKE = 'trust:revoke';

type Json = Record<string, unknown>;

export interface HybridTrustModuleOptions {
  /** The issuing authority: path-type did:atp and either both signing keys or a signer (for example Cloud KMS). */
  issuer: HybridIssuerKeys | HybridIssuerSigner;
  /** The issuer's public DID Document (both keys under assertionMethod). */
  issuerDidDocument: Json;
  /** Public origin + mount path of this router, e.g. https://core.example/vc/trust. Status list URLs are built from it. */
  publicBaseUrl: string;
  store: HybridTrustStore;
  /** HMAC secret for service tokens (see @atp/shared requireServiceAuth). At least 32 characters. */
  jwtSecret: string;
  /** TRQP issuer authorization (createTrqpIssuerAuthorizer). */
  isAuthorizedIssuer: HybridTrustConfig['isAuthorizedIssuer'];
  /** Resolver for issuer DIDs other than this service's own. Absent: only this issuer's credentials can verify. */
  resolveExternalDid?: (did: string) => Promise<Json | undefined> | Json | undefined;
  /** Fetcher for status lists other than this service's own. Absent: those lists are unavailable (verification fails closed). */
  fetchExternalStatusList?: (url: string) => Promise<unknown> | unknown;
  /** Name of the status list this issuer publishes. Default "1". */
  statusListName?: string;
  statusListSizeInBits?: number;
  /** Lifetime of each signed status list. Default 10 minutes; re-signed at half that. Bounds the replay window. */
  statusListTtlSeconds?: number;
  now?: () => Date;
  /** See HybridTrustConfig.notBeforeSkewSeconds. Default 60. */
  notBeforeSkewSeconds?: number;
  /**
   * Requests allowed per client address per minute, per group of routes. Applied before
   * authentication, so a flood of bad tokens is limited too. Defaults: issue 30, verify 300,
   * revoke 60, public (status list and DID Document) 600. If the service sits behind a proxy,
   * configure Express `trust proxy` so the client address is the real one.
   */
  rateLimitPerMinute?: { issue?: number; verify?: number; revoke?: number; public?: number };
  /** Opt-in freshness rules; not requirements of ATP PR #15. */
  requireStatusListExpiry?: boolean;
  maxStatusListAgeSeconds?: number;
  /** EXPERIMENTAL, PRE-STANDARD. ML-DSA parameter sets accepted when verifying. Default ['ML-DSA-65']. */
  experimentalPqAlgorithms?: readonly HybridPqAlgorithm[];
  /** Structured audit sink. Default: one JSON line on stdout. Never receives claims or key material. */
  audit?: (event: Json) => void;
}

const IssueBody = z
  .object({
    subjectDid: z.string().min(1).max(2048),
    trustLevel: z.string().min(1).max(64),
    trustScore: z.number().finite().optional(),
    evaluatedAt: z.string().datetime({ offset: true }).optional(),
    expiresInSeconds: z.number().int().positive().max(366 * 24 * 60 * 60).optional(),
    claimsSource: z.enum(['trust_evaluation', 'issuer_record']),
  })
  .strict();
const VerifyBody = z.object({ credential: z.union([z.record(z.string(), z.unknown()), z.string().min(2).max(64 * 1024)]) }).strict();
const RevokeBody = z.object({ credentialId: z.string().min(1).max(512) }).strict();

export function createHybridTrustModule(options: HybridTrustModuleOptions) {
  if (!options.jwtSecret || options.jwtSecret.length < 32) throw new Error('hybrid trust endpoints: jwtSecret must be at least 32 characters');
  if (options.issuerDidDocument.id !== options.issuer.did) throw new Error('hybrid trust endpoints: issuer DID Document does not match the issuer DID');
  let base = options.publicBaseUrl;
  while (base.endsWith('/')) base = base.slice(0, -1);
  if (!/^https?:\/\//.test(base)) throw new Error('hybrid trust endpoints: publicBaseUrl must be an absolute http(s) URL');
  const listName = options.statusListName ?? '1';
  if (!/^[A-Za-z0-9._-]+$/.test(listName)) throw new Error('hybrid trust endpoints: invalid status list name');
  const listUrl = `${base}/status/${listName}`;
  // The draft requires a suspension entry beside the revocation entry, on a list of its own.
  // This service cannot suspend a credential yet (no store support, no endpoint), so the
  // suspension list it publishes always has every bit clear. The entry and the list are real
  // and verified; what is missing is the operation that would set a bit.
  const suspensionListName = `${listName}-suspension`;
  const suspensionListUrl = `${base}/status/${suspensionListName}`;
  const sizeInBits = options.statusListSizeInBits ?? 131072;
  const listTtl = options.statusListTtlSeconds ?? DEFAULT_STATUS_LIST_TTL_SECONDS;
  const now = options.now ?? (() => new Date());
  const audit = options.audit ?? ((event: Json) => process.stdout.write(`${JSON.stringify(event)}\n`));

  // Signed list cache, keyed by the revoked set. Re-signed when the set changes
  // or the cached copy is past half its lifetime, so a served list is never close to expiry.
  let cache: { key: string; signedAt: number; list: Json } | null = null;
  async function currentStatusList(): Promise<Json> {
    const revoked = await options.store.revokedIndexes(listUrl);
    const key = revoked.join(',');
    const t = now().getTime();
    if (cache && cache.key === key && t >= cache.signedAt && t - cache.signedAt < (listTtl * 1000) / 2) return cache.list;
    const list = await service.issueStatusList({ id: listUrl, issuer: options.issuer, revokedIndexes: revoked, validForSeconds: listTtl, sizeInBits });
    cache = { key, signedAt: t, list };
    return list;
  }

  let suspensionCache: { signedAt: number; list: Json } | null = null;
  async function currentSuspensionList(): Promise<Json> {
    const t = now().getTime();
    if (suspensionCache && t >= suspensionCache.signedAt && t - suspensionCache.signedAt < (listTtl * 1000) / 2) return suspensionCache.list;
    const list = await service.issueStatusList({ id: suspensionListUrl, issuer: options.issuer, statusPurpose: 'suspension', revokedIndexes: [], validForSeconds: listTtl, sizeInBits });
    suspensionCache = { signedAt: t, list };
    return list;
  }

  const service: TrustCredentialService = new TrustCredentialService(null, {
    resolveDid: (did) => (did === options.issuer.did ? options.issuerDidDocument : options.resolveExternalDid?.(did)),
    fetchStatusList: (url) =>
      url === listUrl ? currentStatusList() : url === suspensionListUrl ? currentSuspensionList() : options.fetchExternalStatusList?.(url),
    isAuthorizedIssuer: options.isAuthorizedIssuer,
    now,
    notBeforeSkewSeconds: options.notBeforeSkewSeconds,
    requireStatusListExpiry: options.requireStatusListExpiry,
    maxStatusListAgeSeconds: options.maxStatusListAgeSeconds,
    experimentalPqAlgorithms: options.experimentalPqAlgorithms,
  });

  const auth = (scope: string): RequestHandler => requireServiceAuth({ jwtSecret: options.jwtSecret, requiredScopes: [scope] }) as RequestHandler;
  const caller = (req: Request): string => (req as Request & { serviceAuth?: { sub?: string } }).serviceAuth?.sub ?? 'unknown';
  const bad = (res: Response, status: number, error: string, detail?: string) => res.status(status).json({ success: false, error, ...(detail ? { detail } : {}) });
  const guarded = (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res) => {
    handler(req, res).catch((e: unknown) => {
      audit({ type: 'trust.error', path: req.path, message: e instanceof Error ? e.message : String(e), at: now().toISOString() });
      if (!res.headersSent) bad(res, 500, 'internal_error');
    });
  };

  const limit = (perMinute: number): RequestHandler => rateLimit({
    windowMs: 60_000,
    limit: perMinute,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => { bad(res, 429, 'rate_limited'); },
  });
  const limits = {
    issue: limit(options.rateLimitPerMinute?.issue ?? 30),
    verify: limit(options.rateLimitPerMinute?.verify ?? 300),
    revoke: limit(options.rateLimitPerMinute?.revoke ?? 60),
    public: limit(options.rateLimitPerMinute?.public ?? 600),
  };

  const router = Router();

  router.post('/issue', limits.issue, auth(TRUST_SCOPE_ISSUE), guarded(async (req, res) => {
    const parsed = IssueBody.safeParse(req.body);
    if (!parsed.success) return bad(res, 400, 'invalid_request', parsed.error.issues.map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`).join('; '));
    const body = parsed.data;
    const credentialId = `urn:uuid:${globalThis.crypto.randomUUID()}`;
    const allocation = await options.store.allocate(credentialId, listUrl, sizeInBits);
    const credential = await service.issueTrustCredential({
      id: credentialId,
      subjectDid: body.subjectDid,
      trustLevel: body.trustLevel,
      trustScore: body.trustScore,
      evaluatedAt: body.evaluatedAt,
      expiresInSeconds: body.expiresInSeconds,
      issuer: options.issuer,
      status: { statusListCredential: listUrl, statusListIndex: allocation.statusIndex },
      // Same index in the suspension list: one allocation covers both, and the store needs no change.
      suspension: { statusListCredential: suspensionListUrl, statusListIndex: allocation.statusIndex },
    });
    audit({ type: 'trust.issue', credentialId, subjectDid: body.subjectDid, claimsSource: body.claimsSource, by: caller(req), at: now().toISOString() });
    return res.status(201).json({ success: true, data: { credential, credentialId, statusListCredential: listUrl, statusListIndex: allocation.statusIndex, suspensionListCredential: suspensionListUrl } });
  }));

  router.post('/verify', limits.verify, auth(TRUST_SCOPE_VERIFY), guarded(async (req, res) => {
    const parsed = VerifyBody.safeParse(req.body);
    if (!parsed.success) return bad(res, 400, 'invalid_request', 'body must be { "credential": <object or JSON text> }');
    const result = await service.verifyPresentedTrustCredential(parsed.data.credential);
    audit({ type: 'trust.verify', valid: result.valid, code: result.valid ? 'ACCEPT' : result.code, issuer: result.issuer, by: caller(req), at: now().toISOString() });
    // A completed verification is a 200 whether or not the credential is valid.
    return res.json({ success: true, data: { ...result, code: result.valid ? 'ACCEPT' : result.code, checkedAt: now().toISOString() } });
  }));

  router.post('/revoke', limits.revoke, auth(TRUST_SCOPE_REVOKE), guarded(async (req, res) => {
    const parsed = RevokeBody.safeParse(req.body);
    if (!parsed.success) return bad(res, 400, 'invalid_request', 'body must be { "credentialId": "<id>" }');
    const allocation = await options.store.revoke(parsed.data.credentialId, now());
    if (!allocation) return bad(res, 404, 'credential_not_found');
    cache = null;
    audit({ type: 'trust.revoke', credentialId: allocation.credentialId, by: caller(req), at: now().toISOString() });
    return res.json({ success: true, data: { credentialId: allocation.credentialId, revoked: true, revokedAt: allocation.revokedAt, statusListCredential: allocation.listId, statusListIndex: allocation.statusIndex } });
  }));

  router.get('/status/:name', limits.public, guarded(async (req, res) => {
    if (req.params.name !== listName && req.params.name !== suspensionListName) return bad(res, 404, 'status_list_not_found');
    res.setHeader('Cache-Control', 'no-store');
    const list = req.params.name === listName ? await currentStatusList() : await currentSuspensionList();
    return res.type('application/json').send(JSON.stringify(list));
  }));

  // The issuer's DID Document. `/did.json` is the same document under the name did:atp resolution
  // asks for, so the deployment can route https://<domain>/<path>/did.json straight to it.
  const sendIssuer: RequestHandler = (_req, res) => {
    res.type('application/json').send(JSON.stringify(options.issuerDidDocument));
  };
  router.get('/issuer', limits.public, sendIssuer);
  router.get('/did.json', limits.public, sendIssuer);

  return { router, service, statusListUrl: listUrl, currentStatusList, suspensionListUrl, currentSuspensionList };
}
