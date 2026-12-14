/**
 * Regression: every claim in a credential must be covered by the issuer
 * signature. Before this test, `canonicalizeCredential` passed a sorted list of
 * top-level key names as the JSON.stringify replacer. An array replacer is an
 * allow-list applied at every depth, so nested claims whose names are not also
 * top-level names (trustLevel, trustScore, evaluatedAt, ...) were dropped from
 * the signing input and could be changed without breaking the signature.
 */
import * as ed25519 from '@noble/ed25519';
import { CredentialService } from '../credential.js';
import { jcsCanonicalize } from '../../utils/jcs.js';
import type { VerifiableCredential, CredentialSchema } from '../../models/credential.js';

const ISSUER_DID = 'did:atp:trust-authority';
const ISSUER_PRIVATE_KEY_HEX = '11'.repeat(32); // synthetic test key

const SCHEMA: CredentialSchema = {
  // A single-signature type. AtpTrustCredential itself is hybrid-only and is
  // refused by this service (see hybrid-only-types.test.ts).
  id: 'atp:schema:agent-rating:v1',
  name: 'AgentRatingCredential',
  description: 'test',
  version: '1.0.0',
  properties: {
    trustLevel: { type: 'string', description: 'level', required: true },
    trustScore: { type: 'number', description: 'score', required: false },
    evaluatedAt: { type: 'string', description: 'when', required: true },
  },
  required: ['trustLevel', 'evaluatedAt'],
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

describe('credential signature covers nested claims', () => {
  const realFetch = global.fetch;
  let service: CredentialService;
  let issued: VerifiableCredential;

  beforeAll(async () => {
    const publicKeyHex = Buffer.from(
      await ed25519.getPublicKeyAsync(Buffer.from(ISSUER_PRIVATE_KEY_HEX, 'hex'))
    ).toString('hex');
    process.env.ATP_IDENTITY_URL = 'http://identity.test';
    process.env.ATP_SERVICE_TOKEN = 'test-token';
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ didDocument: { id: ISSUER_DID, verificationMethod: [{ id: `${ISSUER_DID}#key-1`, publicKeyHex }] } }),
    })) as unknown as typeof fetch;

    service = new CredentialService(makeStorage() as never);
    issued = await service.issueCredential({
      schemaId: SCHEMA.id,
      subject: 'did:atp:agent-42',
      claims: { trustLevel: 'basic', trustScore: 1, evaluatedAt: '2026-12-01T00:00:00Z' },
      expirationDate: '2099-01-01T00:00:00Z',
      issuerDid: ISSUER_DID,
      issuerPrivateKey: ISSUER_PRIVATE_KEY_HEX,
    });
  });

  afterAll(() => {
    global.fetch = realFetch;
    delete process.env.ATP_IDENTITY_URL;
    delete process.env.ATP_SERVICE_TOKEN;
  });

  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  it('verifies the credential exactly as issued', async () => {
    const result = await service.verifyCredential({ credential: issued });
    expect(result.checks.signature).toBe(true);
    expect(result.valid).toBe(true);
  });

  it('rejects a credential whose trustLevel was changed after signing', async () => {
    const tampered = clone(issued);
    tampered.credentialSubject.trustLevel = 'enterprise';
    const result = await service.verifyCredential({ credential: tampered });
    expect(result.checks.signature).toBe(false);
    expect(result.valid).toBe(false);
  });

  it('rejects a credential whose trustScore was changed after signing', async () => {
    const tampered = clone(issued);
    tampered.credentialSubject.trustScore = 5;
    const result = await service.verifyCredential({ credential: tampered });
    expect(result.checks.signature).toBe(false);
  });

  it('rejects a credential whose subject was swapped after signing', async () => {
    const tampered = clone(issued);
    tampered.credentialSubject.id = 'did:atp:someone-else';
    const result = await service.verifyCredential({ credential: tampered });
    expect(result.checks.signature).toBe(false);
  });

  it('JCS output is independent of member order and keeps nested members', () => {
    const a = jcsCanonicalize({ b: { z: 1, y: 'x' }, a: [true, null] });
    const b = jcsCanonicalize({ a: [true, null], b: { y: 'x', z: 1 } });
    expect(a).toBe(b);
    expect(a).toBe('{"a":[true,null],"b":{"y":"x","z":1}}');
  });
});
