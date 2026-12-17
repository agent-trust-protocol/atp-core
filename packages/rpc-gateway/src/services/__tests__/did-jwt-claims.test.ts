/**
 * Bearer DID-JWT authentication at the gateway.
 *
 * A DID-JWT is signed by the agent itself. It can prove which DID signed it and
 * nothing more: capabilities and trust level written into it are the agent's own
 * claims, so the gateway must not grant anything on their strength. The token's
 * signature is Ed25519, so the classical-only policy applies to it exactly as it
 * does to a signed auth message.
 */
import * as ed25519 from '@noble/ed25519';
import { base58 } from '@scure/base';
import { CLASSICAL_ONLY_POLICY_ENV, initializeCrypto } from '@atp/shared';
import { DIDJWTService } from '../did-jwt.js';
import { AuthService } from '../auth.js';

initializeCrypto();

const DID = 'did:atp:example.test:agent-1';
const OTHER = 'did:atp:example.test:agent-2';
const multibase = (pub: Uint8Array) => 'z' + base58.encode(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(pub)]));

async function makeAgent(did = DID) {
  const secret = ed25519.utils.randomPrivateKey();
  const pub = await ed25519.getPublicKeyAsync(secret);
  const edMethod = { id: `${did}#key-1`, type: 'Ed25519VerificationKey2020', controller: did, publicKeyMultibase: multibase(pub) };
  const pqMethod = { id: `${did}#pq-1`, type: 'JsonWebKey', controller: did, publicKeyJwk: { kty: 'AKP', alg: 'ML-DSA-65', pub: 'AAAA' } };
  return {
    did,
    secretHex: Buffer.from(secret).toString('hex'),
    legacyDocument: { id: did, verificationMethod: [edMethod] },
    hybridDocument: { id: did, verificationMethod: [edMethod, pqMethod] },
  };
}

function resolving(service: DIDJWTService, documents: Record<string, unknown>): DIDJWTService {
  (service as unknown as { resolveDID: (did: string) => Promise<unknown> }).resolveDID = async (did: string) => documents[did] ?? null;
  return service;
}

function authResolving(documents: Record<string, unknown>): AuthService {
  const auth = new AuthService();
  resolving((auth as unknown as { didJWTService: DIDJWTService }).didJWTService, documents);
  (auth as unknown as { resolveDID: (did: string) => Promise<unknown> }).resolveDID = async (did: string) => documents[did] ?? null;
  return auth;
}

const request = { headers: {}, socket: {} } as any;

describe('gateway bearer DID-JWT', () => {
  const saved = process.env[CLASSICAL_ONLY_POLICY_ENV];
  beforeEach(() => {
    delete process.env[CLASSICAL_ONLY_POLICY_ENV];
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env[CLASSICAL_ONLY_POLICY_ENV];
    else process.env[CLASSICAL_ONLY_POLICY_ENV] = saved;
  });

  it('signs and verifies a token for an Ed25519-only (legacy) identity', async () => {
    const agent = await makeAgent();
    const service = resolving(new DIDJWTService(), { [DID]: agent.legacyDocument });
    const token = await service.createDIDJWT({ did: DID, nonce: 'n1' }, agent.secretHex, DID);
    await expect(service.verifyDIDJWT(token)).resolves.toMatchObject({ did: DID, iss: DID });
  });

  it('refuses a token signed by a key the DID Document does not list', async () => {
    const agent = await makeAgent();
    const impostor = await makeAgent();
    const service = resolving(new DIDJWTService(), { [DID]: agent.legacyDocument });
    const token = await service.createDIDJWT({ did: DID, nonce: 'n1' }, impostor.secretHex, DID);
    await expect(service.verifyDIDJWT(token)).resolves.toBeNull();
  });

  it('refuses a token whose kid names a verification method the DID Document does not have', async () => {
    const agent = await makeAgent();
    const service = resolving(new DIDJWTService(), { [DID]: { ...agent.legacyDocument, verificationMethod: [{ ...agent.legacyDocument.verificationMethod[0], id: `${DID}#other` }] } });
    const token = await service.createDIDJWT({ did: DID, nonce: 'n1' }, agent.secretHex, DID);
    await expect(service.verifyDIDJWT(token)).resolves.toBeNull();
  });

  it('refuses a token whose did claim names another DID than the one that signed it', async () => {
    const agent = await makeAgent();
    const service = resolving(new DIDJWTService(), { [DID]: agent.legacyDocument });
    const token = await service.createDIDJWT({ did: OTHER, nonce: 'n1' }, agent.secretHex, DID);
    await expect(service.verifyDIDJWT(token)).resolves.toBeNull();
  });

  it('refuses an Ed25519-signed token from an identity that has an ML-DSA-65 key (classical-only policy)', async () => {
    const agent = await makeAgent();
    const service = resolving(new DIDJWTService(), { [DID]: agent.hybridDocument });
    const token = await service.createDIDJWT({ did: DID, nonce: 'n1' }, agent.secretHex, DID);
    await expect(service.verifyDIDJWT(token)).resolves.toBeNull();
    process.env[CLASSICAL_ONLY_POLICY_ENV] = 'allow';
    await expect(service.verifyDIDJWT(token)).resolves.toMatchObject({ did: DID });
  });

  it('refuses every DID-JWT when the policy is deny', async () => {
    process.env[CLASSICAL_ONLY_POLICY_ENV] = 'deny';
    const agent = await makeAgent();
    const service = resolving(new DIDJWTService(), { [DID]: agent.legacyDocument });
    const token = await service.createDIDJWT({ did: DID, nonce: 'n1' }, agent.secretHex, DID);
    await expect(service.verifyDIDJWT(token)).resolves.toBeNull();
  });

  it('authenticates the signing DID but grants no capabilities or trust level the token claims for itself', async () => {
    const agent = await makeAgent();
    const auth = authResolving({ [DID]: agent.legacyDocument });
    const token = await new DIDJWTService().createDIDJWT(
      { did: DID, nonce: 'n1', capabilities: ['issue-certificates', 'revoke-certificates'], trustLevel: 'enterprise' },
      agent.secretHex,
      DID
    );
    const context = await auth.authenticateRequest(request, `Bearer ${token}`);
    expect(context).toMatchObject({ authenticated: true, authMethod: 'did-jwt', did: DID });
    expect(context.capabilities).toEqual([]);
    expect(context.trustLevel).toBeUndefined();
  });

  it('takes the trust level from the resolved DID Document, not from the token', async () => {
    const agent = await makeAgent();
    const auth = authResolving({ [DID]: { ...agent.legacyDocument, metadata: { trustLevel: 'basic' } } });
    const token = await new DIDJWTService().createDIDJWT({ did: DID, nonce: 'n1', trustLevel: 'enterprise' }, agent.secretHex, DID);
    const context = await auth.authenticateRequest(request, `Bearer ${token}`);
    expect(context.trustLevel).toBe('basic');
  });
});

describe('AuthService.isAuthorized fails closed', () => {
  const auth = new AuthService();
  it('refuses a required capability when the context carries none', () => {
    expect(auth.isAuthorized({ authenticated: true, authMethod: 'mtls' }, 'issue-certificates')).toBe(false);
    expect(auth.isAuthorized({ authenticated: true, authMethod: 'mtls', capabilities: ['issue-certificates'] }, 'issue-certificates')).toBe(true);
  });
  it('refuses a minimum trust level when the context has no, or an unknown, trust level', () => {
    expect(auth.isAuthorized({ authenticated: true, authMethod: 'mtls' }, undefined, 'verified')).toBe(false);
    expect(auth.isAuthorized({ authenticated: true, authMethod: 'mtls', trustLevel: 'made-up' }, undefined, 'verified')).toBe(false);
    expect(auth.isAuthorized({ authenticated: true, authMethod: 'mtls', trustLevel: 'premium' }, undefined, 'verified')).toBe(true);
  });
});
