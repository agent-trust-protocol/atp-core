/**
 * Downgrade protection on the legacy (single Ed25519 signature) credential path.
 *
 * An issuer whose DID Document lists an ML-DSA-65 key has moved to
 * post-quantum keys. A credential from that issuer that carries only an
 * Ed25519 signature is refused under the default classical-only policy,
 * because anyone who can forge Ed25519 could otherwise still issue in that
 * issuer's name. Issuers with no ML-DSA-65 key keep verifying.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { CredentialService } from '../credential.js';
import type { VerifiableCredential, CredentialSchema } from '../../models/credential.js';

const ISSUER_DID = 'did:atp:legacy-issuer';
const ISSUER_PRIVATE_KEY_HEX = '22'.repeat(32); // synthetic test key
const POLICY_ENV = 'ATP_CLASSICAL_ONLY_SIGNATURES';

const SCHEMA: CredentialSchema = {
  id: 'atp:schema:agent-rating:v1',
  name: 'AgentRatingCredential',
  description: 'test',
  version: '1.0.0',
  properties: {
    rating: { type: 'string', description: 'rating', required: true },
  },
  required: ['rating'],
};

const makeStorage = () => ({
  storeCredential: jest.fn(async () => undefined),
  getCredential: jest.fn(async () => null),
  revokeCredential: jest.fn(async () => undefined),
  isCredentialRevoked: jest.fn(async () => false),
  storeSchema: jest.fn(async () => undefined),
  getSchema: jest.fn(async () => SCHEMA),
  getSchemaByName: jest.fn(async () => SCHEMA),
  listSchemas: jest.fn(async () => [SCHEMA]),
});

describe('legacy Ed25519-only credential from an issuer with a post-quantum key', () => {
  const realFetch = global.fetch;
  const realPolicy = process.env[POLICY_ENV];
  let service: CredentialService;
  let issued: VerifiableCredential;
  let ed25519Method: Record<string, unknown>;
  let mlDsa65Method: Record<string, unknown>;

  /** Serve this list of verification methods as the issuer's DID Document. */
  const serve = (verificationMethod: unknown[]): void => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ didDocument: { id: ISSUER_DID, verificationMethod } }),
    })) as unknown as typeof fetch;
  };

  beforeAll(async () => {
    const publicKeyHex = Buffer.from(
      await ed25519.getPublicKeyAsync(Buffer.from(ISSUER_PRIVATE_KEY_HEX, 'hex'))
    ).toString('hex');
    ed25519Method = { id: `${ISSUER_DID}#key-ed25519`, type: 'Ed25519VerificationKey2020', controller: ISSUER_DID, publicKeyHex };

    // The shape the identity service publishes: an RFC 9964 AKP JWK.
    const pq = ml_dsa65.keygen(new Uint8Array(32).fill(0x51));
    mlDsa65Method = {
      id: `${ISSUER_DID}#key-mldsa65`,
      type: 'JsonWebKey',
      controller: ISSUER_DID,
      publicKeyJwk: { kty: 'AKP', alg: 'ML-DSA-65', pub: Buffer.from(pq.publicKey).toString('base64url') },
    };

    process.env.ATP_IDENTITY_URL = 'http://identity.test';
    process.env.ATP_SERVICE_TOKEN = 'test-token';
    service = new CredentialService(makeStorage() as never);
    issued = await service.issueCredential({
      schemaId: SCHEMA.id,
      subject: 'did:atp:agent-42',
      claims: { rating: 'good' },
      expirationDate: '2099-01-01T00:00:00Z',
      issuerDid: ISSUER_DID,
      issuerPrivateKey: ISSUER_PRIVATE_KEY_HEX,
    });
  });

  beforeEach(() => {
    delete process.env[POLICY_ENV];
  });

  afterAll(() => {
    global.fetch = realFetch;
    delete process.env.ATP_IDENTITY_URL;
    delete process.env.ATP_SERVICE_TOKEN;
    if (realPolicy === undefined) delete process.env[POLICY_ENV];
    else process.env[POLICY_ENV] = realPolicy;
  });

  it('accepts it when the issuer has no ML-DSA-65 key', async () => {
    serve([ed25519Method]);
    const result = await service.verifyCredential({ credential: issued });
    expect(result.checks.signature).toBe(true);
    expect(result.valid).toBe(true);
  });

  it('refuses it by default when the issuer DID Document lists an ML-DSA-65 key', async () => {
    serve([ed25519Method, mlDsa65Method]);
    const result = await service.verifyCredential({ credential: issued });
    expect(result.checks.signature).toBe(false);
    expect(result.valid).toBe(false);
  });

  it('accepts it when the deployment sets the policy to allow', async () => {
    process.env[POLICY_ENV] = 'allow';
    serve([ed25519Method, mlDsa65Method]);
    const result = await service.verifyCredential({ credential: issued });
    expect(result.checks.signature).toBe(true);
    expect(result.valid).toBe(true);
  });

  it('refuses it by default when the listed ML-DSA-65 key does not decode', async () => {
    serve([ed25519Method, { ...mlDsa65Method, publicKeyJwk: { kty: 'AKP', alg: 'ML-DSA-65', pub: 'AAAA' } }]);
    const result = await service.verifyCredential({ credential: issued });
    expect(result.checks.signature).toBe(false);
  });

  it('refuses it by default when the key is listed in the older Dilithium encoding', async () => {
    const older = { id: `${ISSUER_DID}#key-mldsa65`, type: 'DilithiumVerificationKey2023', controller: ISSUER_DID, publicKeyMultibase: 'zSynthetic' };
    serve([ed25519Method, older]);
    expect((await service.verifyCredential({ credential: issued })).checks.signature).toBe(false);

    process.env[POLICY_ENV] = 'allow';
    expect((await service.verifyCredential({ credential: issued })).checks.signature).toBe(true);
  });
});
