/**
 * Gateway message authentication and the classical-only signature policy.
 *
 * The property under test: an identity whose DID Document lists an ML-DSA-65
 * key cannot be authenticated through its Ed25519 key alone. Without that, a
 * forged Ed25519 signature would impersonate an agent that has already moved
 * to post-quantum keys.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { base58 } from '@scure/base';
import { randomBytes } from 'crypto';
import { CLASSICAL_ONLY_POLICY_ENV, initializeCrypto, nonceService } from '@atp/shared';
import { AuthService } from '../auth.js';

initializeCrypto();

const DID = 'did:atp:example.test:agent-1';

function multibaseEd25519(publicKey: Uint8Array): string {
  return 'z' + base58.encode(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(publicKey)]));
}

async function makeAgent() {
  const edSecret = ed25519.utils.randomPrivateKey();
  const edPublic = await ed25519.getPublicKeyAsync(edSecret);
  const pq = ml_dsa65.keygen(randomBytes(32));
  const edMethod = { id: `${DID}#key-1`, type: 'Ed25519VerificationKey2020', publicKeyMultibase: multibaseEd25519(edPublic) };
  const pqMethod = {
    id: `${DID}#pq-1`,
    type: 'JsonWebKey',
    publicKeyJwk: { kty: 'AKP', alg: 'ML-DSA-65', pub: Buffer.from(pq.publicKey).toString('base64url') },
  };
  return {
    legacyDocument: { id: DID, verificationMethod: [edMethod] },
    hybridDocument: { id: DID, verificationMethod: [edMethod, pqMethod] },
    edMethod,
    edPublic,
    pqPublic: pq.publicKey,
    signEd25519: async (message: string) =>
      Buffer.from(await ed25519.signAsync(Buffer.from(message, 'utf8'), edSecret)).toString('hex'),
    signMlDsa65: (message: string) =>
      Buffer.from(ml_dsa65.sign(Buffer.from(message, 'utf8'), pq.secretKey)).toString('hex'),
  };
}

function serviceResolving(document: unknown): AuthService {
  const service = new AuthService();
  (service as unknown as { resolveDID: (did: string) => Promise<unknown> }).resolveDID = async () => document;
  return service;
}

function authMessage(proof: string, timestamp: number) {
  return { did: DID, timestamp, nonce: randomBytes(16).toString('hex'), proof };
}

describe('AuthService.verifyAuth — classical-only signature policy', () => {
  const saved = process.env[CLASSICAL_ONLY_POLICY_ENV];

  beforeEach(() => {
    delete process.env[CLASSICAL_ONLY_POLICY_ENV];
    jest.spyOn(nonceService, 'validateNonce').mockResolvedValue(true);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env[CLASSICAL_ONLY_POLICY_ENV];
    else process.env[CLASSICAL_ONLY_POLICY_ENV] = saved;
  });

  it('accepts an Ed25519 proof from a legacy identity that has no ML-DSA-65 key', async () => {
    const agent = await makeAgent();
    const timestamp = Date.now();
    const proof = await agent.signEd25519(`${DID}:${timestamp}`);
    await expect(serviceResolving(agent.legacyDocument).verifyAuth(authMessage(proof, timestamp))).resolves.toBe(true);
  });

  it('refuses a VALID Ed25519 proof from an identity that has an ML-DSA-65 key (the downgrade)', async () => {
    const agent = await makeAgent();
    const timestamp = Date.now();
    const proof = await agent.signEd25519(`${DID}:${timestamp}`);
    await expect(serviceResolving(agent.hybridDocument).verifyAuth(authMessage(proof, timestamp))).resolves.toBe(false);
  });

  it('accepts an ML-DSA-65 proof from that same identity', async () => {
    const agent = await makeAgent();
    const timestamp = Date.now();
    const proof = agent.signMlDsa65(`${DID}:${timestamp}`);
    await expect(serviceResolving(agent.hybridDocument).verifyAuth(authMessage(proof, timestamp))).resolves.toBe(true);
  });

  it('rejects an ML-DSA-65 proof over a different challenge', async () => {
    const agent = await makeAgent();
    const timestamp = Date.now();
    const proof = agent.signMlDsa65(`${DID}:${timestamp - 1}`);
    await expect(serviceResolving(agent.hybridDocument).verifyAuth(authMessage(proof, timestamp))).resolves.toBe(false);
  });

  it('accepts the Ed25519 proof again only when the deployment opts back in with `allow`', async () => {
    process.env[CLASSICAL_ONLY_POLICY_ENV] = 'allow';
    const agent = await makeAgent();
    const timestamp = Date.now();
    const proof = await agent.signEd25519(`${DID}:${timestamp}`);
    await expect(serviceResolving(agent.hybridDocument).verifyAuth(authMessage(proof, timestamp))).resolves.toBe(true);
  });

  it('fails closed when the document declares an ML-DSA-65 key that does not decode, even under `allow`', async () => {
    process.env[CLASSICAL_ONLY_POLICY_ENV] = 'allow';
    const agent = await makeAgent();
    const broken = {
      id: DID,
      verificationMethod: [
        agent.edMethod,
        { id: `${DID}#pq-1`, type: 'JsonWebKey', publicKeyJwk: { kty: 'AKP', alg: 'ML-DSA-65', pub: 'AAAA' } },
      ],
    };
    const timestamp = Date.now();
    const proof = await agent.signEd25519(`${DID}:${timestamp}`);
    await expect(serviceResolving(broken).verifyAuth(authMessage(proof, timestamp))).resolves.toBe(false);
  });

  it('reads the ML-DSA-65 key from the older multibase hybrid encoding', async () => {
    const agent = await makeAgent();
    const combined = Buffer.concat([Buffer.from(agent.edPublic), Buffer.from(agent.pqPublic)]);
    const older = {
      id: DID,
      verificationMethod: [
        agent.edMethod,
        { id: `${DID}#pq-1`, type: 'DilithiumVerificationKey2023', publicKeyMultibase: multibaseEd25519(combined) },
      ],
    };
    const timestamp = Date.now();
    const service = serviceResolving(older);
    await expect(service.verifyAuth(authMessage(agent.signMlDsa65(`${DID}:${timestamp}`), timestamp))).resolves.toBe(true);
    await expect(
      service.verifyAuth(authMessage(await agent.signEd25519(`${DID}:${timestamp}`), timestamp))
    ).resolves.toBe(false);
  });
});
