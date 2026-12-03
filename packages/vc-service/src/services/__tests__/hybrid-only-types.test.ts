/**
 * AtpTrustCredential and BitstringStatusListCredential are hybrid-only. The
 * single-signature CredentialService must refuse to issue or verify them, and
 * the trust-scoring adapter must never credit one through that service.
 */
import { CredentialService, HYBRID_ONLY_ERROR, requiresHybridProfile } from '../credential.js';
import { VcServiceCredentialVerifier } from '../credential-verifier.js';
import type { CredentialSchema, VerifiableCredential } from '../../models/credential.js';

const schema = (name: string): CredentialSchema => ({ id: `s:${name}`, name, description: 'd', version: '1', properties: {}, required: [] });
const storage = (s: CredentialSchema) => ({
  getSchema: jest.fn(async () => s), getSchemaByName: jest.fn(async () => s), storeCredential: jest.fn(async () => undefined),
  isCredentialRevoked: jest.fn(async () => false), getCredential: jest.fn(async () => null), revokeCredential: jest.fn(), storeSchema: jest.fn(), listSchemas: jest.fn(async () => [s]),
});
const legacy = (type: string): VerifiableCredential => ({
  '@context': ['https://www.w3.org/2018/credentials/v1'], id: 'urn:uuid:x', type: ['VerifiableCredential', type], issuer: 'did:atp:issuer',
  issuanceDate: new Date().toISOString(), credentialSubject: { id: 'did:atp:agent', trustLevel: 'enterprise' },
  proof: { type: 'Ed25519Signature2020', created: new Date().toISOString(), verificationMethod: 'did:atp:issuer#key-1', proofPurpose: 'assertionMethod', proofValue: 'sig' },
});

describe('hybrid-only credential types on the single-signature path', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  it.each(['AtpTrustCredential', 'BitstringStatusListCredential'])('CredentialService refuses to issue %s', async (name) => {
    const st = storage(schema(name));
    const service = new CredentialService(st as never);
    await expect(service.issueCredential({ schemaId: `s:${name}`, subject: 'did:atp:agent', claims: {}, issuerDid: 'did:atp:issuer', issuerPrivateKey: '11'.repeat(32) }))
      .rejects.toThrow(HYBRID_ONLY_ERROR);
    expect(st.storeCredential).not.toHaveBeenCalled();
  });

  it.each(['AtpTrustCredential', 'BitstringStatusListCredential'])('CredentialService refuses to verify %s and does no key lookup', async (name) => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    const service = new CredentialService(storage(schema(name)) as never);
    const result = await service.verifyCredential({ credential: legacy(name) });
    expect(result).toMatchObject({ valid: false, error: HYBRID_ONLY_ERROR });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('still issues ordinary single-signature types', async () => {
    const service = new CredentialService(storage(schema('EmployeeCredential')) as never);
    const cred = await service.issueCredential({ schemaId: 's:EmployeeCredential', subject: 'did:atp:agent', claims: {}, issuerDid: 'did:atp:issuer', issuerPrivateKey: '11'.repeat(32) });
    expect(cred.type).toContain('EmployeeCredential');
  });

  it('trust-scoring adapter never sends a trust credential to the single-signature verifier', async () => {
    const verifyCredential = jest.fn(async () => ({ valid: true, checks: {} }));
    const row = { type: 'AtpTrustCredential', issuer: 'did:atp:issuer', credential_data: legacy('AtpTrustCredential') };

    const withoutHybrid = new VcServiceCredentialVerifier({ verifyCredential } as never);
    expect(await withoutHybrid.isVerified(row)).toBe(false);

    const hybrid = jest.fn(async () => true);
    const withHybrid = new VcServiceCredentialVerifier({ verifyCredential } as never, undefined, hybrid);
    expect(await withHybrid.isVerified(row)).toBe(true);
    expect(hybrid).toHaveBeenCalledTimes(1);

    expect(verifyCredential).not.toHaveBeenCalled();
  });

  it('requiresHybridProfile only matches the listed types', () => {
    expect(requiresHybridProfile(['VerifiableCredential', 'AtpTrustCredential'])).toBe(true);
    expect(requiresHybridProfile(['VerifiableCredential', 'EmployeeCredential'])).toBe(false);
    expect(requiresHybridProfile(undefined)).toBe(false);
  });
});
