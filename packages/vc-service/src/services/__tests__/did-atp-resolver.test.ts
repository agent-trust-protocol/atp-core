/**
 * Resolving and verifying another issuer's did:atp DID Document, and using it
 * to verify that issuer's credential end to end. Synthetic keys only.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { buildAtpV2Did } from '@atp/shared';
import {
  ATP_CONTEXT_TERM, HYBRID_SIGNATURE_PROPERTY, hybridIssuerVerificationMethods, localHybridSigner,
  signHybridDidDocument, verifyHybridDidDocument, type HybridIssuerSigner,
} from '../hybrid-credential.js';
import { createDidAtpResolver, createStatusListFetcher, didAtpToUrl, isPrivateAddress } from '../did-atp-resolver.js';
import { TrustCredentialService } from '../trust-credential.js';

type Json = Record<string, any>;

async function makeIssuer(domain: string, seedByte: number) {
  const ed25519SecretKey = new Uint8Array(32).fill(seedByte);
  const edPub = await ed25519.getPublicKeyAsync(ed25519SecretKey);
  const pq = ml_dsa65.keygen(new Uint8Array(32).fill(seedByte + 1));
  const did = buildAtpV2Did(domain, ['trust'], edPub, pq.publicKey);
  const m = hybridIssuerVerificationMethods(did, edPub, pq.publicKey);
  const signer = localHybridSigner({ did, ed25519SecretKey, mlDsa65SecretKey: pq.secretKey, ed25519VerificationMethod: m.ed25519VerificationMethod, mlDsa65VerificationMethod: m.mlDsa65VerificationMethod });
  const unsigned: Json = { '@context': ['https://www.w3.org/ns/did/v1', ATP_CONTEXT_TERM], id: did, verificationMethod: m.verificationMethod, authentication: m.assertionMethod, assertionMethod: m.assertionMethod };
  const document = (await signHybridDidDocument(unsigned, signer)) as Json;
  return { did, signer, unsigned, document, methods: m };
}

const PUBLIC_LOOKUP = async () => ['93.184.216.34'];
const serve = (pages: Record<string, { status?: number; body: string; headers?: Record<string, string> }>) => {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const page = pages[url];
    if (!page) return new Response('not found', { status: 404 });
    return new Response(page.body, { status: page.status ?? 200, headers: page.headers });
  };
  return { fetchImpl, requests };
};

describe('did:atp → URL', () => {
  it('maps a path-type DID to its did.json', async () => {
    const { did } = await makeIssuer('issuer.test.example', 0x41);
    expect(didAtpToUrl(did)).toBe('https://issuer.test.example/trust/did.json');
  });
  it('refuses a root DID and other methods', () => {
    expect(() => didAtpToUrl('did:atp:issuer.test.example')).toThrow();
    expect(() => didAtpToUrl('did:web:issuer.test.example:trust')).toThrow();
  });
});

describe('private address detection', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'not-an-ip'])('%s is not public', (a) => {
    expect(isPrivateAddress(a)).toBe(true);
  });
  it.each(['93.184.216.34', '8.8.8.8', '2606:4700::1111'])('%s is public', (a) => {
    expect(isPrivateAddress(a)).toBe(false);
  });
});

describe('hybrid DID Document', () => {
  it('verifies when both signatures and both fingerprints hold', async () => {
    const { did, document } = await makeIssuer('issuer.test.example', 0x41);
    expect(await verifyHybridDidDocument(document, did)).toMatchObject({ valid: true, code: 'ACCEPT' });
    const header = JSON.parse(Buffer.from(String(document[HYBRID_SIGNATURE_PROPERTY]).split('.')[0], 'base64url').toString());
    expect(header.typ).toBe('application/atp-did-document+jws');
  });

  const reject = async (mutate: (d: Json) => void, code: string, expectedDid?: string) => {
    const { did, document } = await makeIssuer('issuer.test.example', 0x41);
    const copy = structuredClone(document);
    mutate(copy);
    expect(await verifyHybridDidDocument(copy, expectedDid ?? did)).toMatchObject({ valid: false, code });
  };
  it('rejects a document with no ML-DSA-65 signature', () => reject((d) => { delete d[HYBRID_SIGNATURE_PROPERTY]; }, 'MISSING_HYBRID_SIGNATURE'));
  it('rejects a document with no Ed25519 proof', () => reject((d) => { delete d.proof; }, 'MISSING_DATA_INTEGRITY_PROOF'));
  it('rejects changed content', () => reject((d) => { d.service = [{ id: '#x', type: 'X', serviceEndpoint: 'https://attacker.test.example' }]; }, 'BOTH_SIGNATURES_INVALID'));
  it('rejects a key removed from authentication', () => reject((d) => { d.authentication = [d.authentication[0]]; }, 'MLDSA_KEY_NOT_IN_AUTHENTICATION'));
  it('rejects a document served for a different DID', async () => {
    const other = await makeIssuer('issuer.test.example', 0x51);
    await reject(() => undefined, 'DID_DOCUMENT_ID_MISMATCH', other.did);
  });
  it('rejects a document signed by keys that do not match the DID fingerprints', async () => {
    const a = await makeIssuer('issuer.test.example', 0x41);
    const b = await makeIssuer('issuer.test.example', 0x51);
    // b's keys and signatures, relabelled as a's DID.
    const forged = JSON.parse(JSON.stringify(b.unsigned).split(b.did).join(a.did));
    const relabelled: HybridIssuerSigner = { ...b.signer, did: a.did, ed25519VerificationMethod: b.signer.ed25519VerificationMethod.replace(b.did, a.did), mlDsa65VerificationMethod: b.signer.mlDsa65VerificationMethod.replace(b.did, a.did) };
    const signed = await signHybridDidDocument(forged, relabelled);
    const result = await verifyHybridDidDocument(signed, a.did);
    expect(result.valid).toBe(false);
    expect(result.code).toMatch(/NOT_BOUND_TO_DID/);
  });
  it('a credential typ cannot stand in for the DID Document typ', async () => {
    const { did, unsigned, signer } = await makeIssuer('issuer.test.example', 0x41);
    const header = Buffer.from(JSON.stringify({ alg: 'ML-DSA-65', b64: false, crit: ['b64'], kid: signer.mlDsa65VerificationMethod, typ: 'application/atp-trust-credential+jws' })).toString('base64url');
    void header;
    const wrongTyp: HybridIssuerSigner = { ...signer };
    const doc = (await signHybridDidDocument(unsigned, wrongTyp)) as Json;
    const [, , sig] = String(doc[HYBRID_SIGNATURE_PROPERTY]).split('.');
    doc[HYBRID_SIGNATURE_PROPERTY] = `${header}..${sig}`;
    expect(await verifyHybridDidDocument(doc, did)).toMatchObject({ valid: false, code: 'JWS_WRONG_TYP' });
  });
});

describe('did:atp resolver', () => {
  it('returns a verified document and asks for it over HTTPS without following redirects', async () => {
    const issuer = await makeIssuer('issuer.test.example', 0x41);
    const { fetchImpl, requests } = serve({ 'https://issuer.test.example/trust/did.json': { body: JSON.stringify(issuer.document) } });
    const resolve = createDidAtpResolver({ fetch: fetchImpl, lookup: PUBLIC_LOOKUP });
    expect(await resolve(issuer.did)).toEqual(issuer.document);
    expect(requests).toHaveLength(1);
    expect(requests[0].init.redirect).toBe('error');
  });

  it('caches a verified document, and retries a failure only after the negative cache expires', async () => {
    const issuer = await makeIssuer('issuer.test.example', 0x41);
    const pages: Record<string, { body: string }> = {};
    const { fetchImpl, requests } = serve(pages);
    let t = Date.parse('2026-12-03T00:00:00Z');
    const resolve = createDidAtpResolver({ fetch: fetchImpl, lookup: PUBLIC_LOOKUP, now: () => new Date(t), cacheSeconds: 300, negativeCacheSeconds: 30 });
    expect(await resolve(issuer.did)).toBeUndefined();
    expect(await resolve(issuer.did)).toBeUndefined();
    expect(requests).toHaveLength(1);
    pages['https://issuer.test.example/trust/did.json'] = { body: JSON.stringify(issuer.document) };
    t += 31_000;
    expect(await resolve(issuer.did)).toBeDefined();
    expect(await resolve(issuer.did)).toBeDefined();
    expect(requests).toHaveLength(2);
    t += 301_000;
    await resolve(issuer.did);
    expect(requests).toHaveLength(3);
  });

  const failsWith = async (reason: RegExp, setup: (issuer: Awaited<ReturnType<typeof makeIssuer>>) => { pages?: Record<string, any>; lookup?: () => Promise<string[]>; fetch?: any; maxBytes?: number }) => {
    const issuer = await makeIssuer('issuer.test.example', 0x41);
    const s = setup(issuer);
    const { fetchImpl, requests } = serve(s.pages ?? {});
    const failures: string[] = [];
    const resolve = createDidAtpResolver({ fetch: s.fetch ?? fetchImpl, lookup: s.lookup ?? PUBLIC_LOOKUP, maxBytes: s.maxBytes, onFailure: (_d, r) => failures.push(r) });
    expect(await resolve(issuer.did)).toBeUndefined();
    expect(failures[0]).toMatch(reason);
    return requests;
  };
  const url = 'https://issuer.test.example/trust/did.json';
  it('refuses a host that resolves to a private address, without fetching', async () => {
    const requests = await failsWith(/HOST_NOT_PUBLIC/, (i) => ({ pages: { [url]: { body: JSON.stringify(i.document) } }, lookup: async () => ['10.0.0.5'] }));
    expect(requests).toHaveLength(0);
  });
  it('refuses when any of several addresses is private', () => failsWith(/HOST_NOT_PUBLIC/, () => ({ lookup: async () => ['93.184.216.34', '169.254.169.254'] })));
  it('refuses when the lookup fails', () => failsWith(/HOST_LOOKUP_FAILED/, () => ({ lookup: async () => { throw new Error('ENOTFOUND'); } })));
  it('treats a redirect as a failure', () => failsWith(/FETCH_FAILED/, () => ({ fetch: async () => { throw new TypeError('redirect mode is set to error'); } })));
  it('refuses a non-200 answer', () => failsWith(/HTTP_404/, () => ({})));
  it('refuses an oversized document', () => failsWith(/DOCUMENT_TOO_LARGE/, (i) => ({ pages: { [url]: { body: JSON.stringify(i.document) } }, maxBytes: 100 })));
  it('refuses a document with a duplicated member name', () => failsWith(/DOCUMENT_NOT_JSON/, (i) => ({ pages: { [url]: { body: `{"id":${JSON.stringify(i.did)},${JSON.stringify(i.document).slice(1)}` } } })));
  it('refuses a tampered document', () => failsWith(/DOCUMENT_REJECTED_BOTH_SIGNATURES_INVALID/, (i) => ({ pages: { [url]: { body: JSON.stringify({ ...i.document, alsoKnownAs: ['did:web:attacker.test.example'] }) } } })));
  it('refuses an unsigned document', () => failsWith(/DOCUMENT_REJECTED_MISSING_HYBRID_SIGNATURE/, (i) => ({ pages: { [url]: { body: JSON.stringify(i.unsigned) } } })));
  it('refuses a classical-only document', () => failsWith(/DOCUMENT_REJECTED_MISSING_HYBRID_SIGNATURE/, (i) => {
    const { [HYBRID_SIGNATURE_PROPERTY]: _removed, ...classicalOnly } = i.document;
    return { pages: { [url]: { body: JSON.stringify(classicalOnly) } } };
  }));
});

describe('status list fetcher', () => {
  it('fetches over HTTPS only and never from a private host', async () => {
    const { fetchImpl, requests } = serve({ 'https://issuer.test.example/status/1': { body: '{"a":1}' } });
    const get = createStatusListFetcher({ fetch: fetchImpl, lookup: PUBLIC_LOOKUP });
    expect(await get('https://issuer.test.example/status/1')).toBe('{"a":1}');
    expect(await get('http://issuer.test.example/status/1')).toBeUndefined();
    expect(await createStatusListFetcher({ fetch: fetchImpl, lookup: async () => ['127.0.0.1'] })('https://issuer.test.example/status/1')).toBeUndefined();
    expect(await get('https://169.254.169.254/latest/meta-data')).toBeUndefined();
    expect(requests).toHaveLength(1);
  });
});

describe('verifying another issuer end to end', () => {
  const setup = async () => {
    const issuer = await makeIssuer('other-issuer.test.example', 0x61);
    const listUrl = 'https://other-issuer.test.example/status/1';
    const suspensionUrl = 'https://other-issuer.test.example/status/1-suspension';
    const issuing = new TrustCredentialService(null);
    const credential = (await issuing.issueTrustCredential({ subjectDid: 'did:atp:agents.test.example:billing', trustLevel: 'verified', trustScore: 4, issuer: issuer.signer, status: { statusListCredential: listUrl, statusListIndex: 12 }, suspension: { statusListCredential: suspensionUrl, statusListIndex: 12 } })) as Json;
    const pages: Record<string, { body: string }> = {
      'https://other-issuer.test.example/trust/did.json': { body: JSON.stringify(issuer.document) },
      [listUrl]: { body: JSON.stringify(await issuing.issueStatusList({ id: listUrl, issuer: issuer.signer, validForSeconds: 3600 })) },
      [suspensionUrl]: { body: JSON.stringify(await issuing.issueStatusList({ id: suspensionUrl, issuer: issuer.signer, statusPurpose: 'suspension', validForSeconds: 3600 })) },
    };
    const { fetchImpl } = serve(pages);
    let authorized = true;
    const verifying = new TrustCredentialService(null, {
      resolveDid: createDidAtpResolver({ fetch: fetchImpl, lookup: PUBLIC_LOOKUP, cacheSeconds: 0, negativeCacheSeconds: 0 }),
      fetchStatusList: createStatusListFetcher({ fetch: fetchImpl, lookup: PUBLIC_LOOKUP }),
      isAuthorizedIssuer: () => authorized,
      notBeforeSkewSeconds: 60,
    });
    return { issuer, issuing, credential, pages, listUrl, verifying, setAuthorized: (v: boolean) => { authorized = v; } };
  };

  it('accepts a valid credential from a resolved issuer', async () => {
    const s = await setup();
    expect(await s.verifying.verifyPresentedTrustCredential(s.credential)).toMatchObject({ valid: true, issuer: s.issuer.did });
  });
  it('rejects it once the issuer revokes it', async () => {
    const s = await setup();
    s.pages[s.listUrl] = { body: JSON.stringify(await s.issuing.issueStatusList({ id: s.listUrl, issuer: s.issuer.signer, revokedIndexes: [12], validForSeconds: 3600 })) };
    expect(await s.verifying.verifyPresentedTrustCredential(s.credential)).toMatchObject({ valid: false, code: 'REVOKED' });
  });
  it('rejects it when the issuer is not authorized in the trust registry', async () => {
    const s = await setup();
    s.setAuthorized(false);
    expect(await s.verifying.verifyPresentedTrustCredential(s.credential)).toMatchObject({ valid: false, code: 'ISSUER_NOT_AUTHORIZED_TRQP' });
  });
  it('rejects it when the DID Document cannot be fetched', async () => {
    const s = await setup();
    delete s.pages['https://other-issuer.test.example/trust/did.json'];
    expect(await s.verifying.verifyPresentedTrustCredential(s.credential)).toMatchObject({ valid: false, code: 'ISSUER_DID_UNRESOLVED' });
  });
  it('rejects it when the DID Document has lost its ML-DSA-65 signature', async () => {
    const s = await setup();
    const { [HYBRID_SIGNATURE_PROPERTY]: _removed, ...classicalOnly } = s.issuer.document;
    s.pages['https://other-issuer.test.example/trust/did.json'] = { body: JSON.stringify(classicalOnly) };
    expect(await s.verifying.verifyPresentedTrustCredential(s.credential)).toMatchObject({ valid: false, code: 'ISSUER_DID_UNRESOLVED' });
  });
  it('rejects it when the status list cannot be fetched', async () => {
    const s = await setup();
    delete s.pages[s.listUrl];
    expect(await s.verifying.verifyPresentedTrustCredential(s.credential)).toMatchObject({ valid: false, code: 'STATUS_LIST_UNAVAILABLE' });
  });
});
