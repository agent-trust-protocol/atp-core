/**
 * Cloud KMS issuer signing, against an in-memory stand-in for the Google APIs.
 * NOT covered here: a call to real Cloud KMS. That needs a Google Cloud
 * project and is listed as "not run" in the patch report.
 */
import { createGcpKmsHybridSigner, assertKmsKeysAreSplit, crc32c } from '../gcp-kms-signer.js';
import { hybridIssuerVerificationMethods, verifyHybridCredential, VC_V2_CONTEXT, ATP_CONTEXT_TERM } from '../hybrid-credential.js';
import { TrustCredentialService } from '../trust-credential.js';
import { createFakeKms, ED_VERSION, PQ_VERSION, ED_SA, PQ_SA, type FakeKms } from '../../test-support/fake-gcp-kms.js';

const options = (fake: FakeKms) => ({
  domain: 'kms-issuer.test.example',
  path: ['trust'],
  ed25519: { keyVersion: ED_VERSION, serviceAccount: ED_SA },
  mlDsa65: { keyVersion: PQ_VERSION, serviceAccount: PQ_SA },
  fetch: fake.fetch,
});
const message = new TextEncoder().encode('synthetic message');

describe('crc32c', () => {
  it('matches the published check value', () => {
    expect(crc32c(new TextEncoder().encode('123456789'))).toBe(0xe3069283);
  });
});

describe('Cloud KMS hybrid signer', () => {
  it('issues a credential that verifies under the hybrid profile, without holding either private key', async () => {
    const fake = await createFakeKms();
    const { signer, ed25519PublicKey, mlDsa65PublicKey } = await createGcpKmsHybridSigner(options(fake));
    expect(Object.keys(signer).sort()).toEqual(['did', 'ed25519VerificationMethod', 'mlDsa65VerificationMethod', 'signEd25519', 'signMlDsa65']);
    const methods = hybridIssuerVerificationMethods(signer.did, ed25519PublicKey, mlDsa65PublicKey);
    const service = new TrustCredentialService(null);
    const credential = await service.issueTrustCredential({
      subjectDid: 'did:atp:agents.test.example:billing', trustLevel: 'verified', trustScore: 4, issuer: signer,
      status: { statusListCredential: 'https://kms-issuer.test.example/vc/trust/status/1', statusListIndex: 7 },
      suspension: { statusListCredential: 'https://kms-issuer.test.example/vc/trust/status/1-suspension', statusListIndex: 7 },
    });
    const result = await verifyHybridCredential(credential, 'AtpTrustCredential', {
      now: new Date(),
      resolveDid: () => ({ id: signer.did, verificationMethod: methods.verificationMethod, assertionMethod: methods.assertionMethod }),
    });
    expect(result).toMatchObject({ valid: true, code: 'ACCEPT' });
    expect(credential['@context']).toEqual(expect.arrayContaining([VC_V2_CONTEXT, ATP_CONTEXT_TERM]));
  });

  it('uses a different identity for each key, and each token only for its own key', async () => {
    const fake = await createFakeKms();
    const { signer } = await createGcpKmsHybridSigner(options(fake));
    await signer.signEd25519(message);
    await signer.signMlDsa65(message);
    const kmsCalls = fake.calls.filter((c) => c.url.includes('cloudkms'));
    expect(kmsCalls.filter((c) => c.url.includes(ED_VERSION)).every((c) => c.token === `token-for-${ED_SA}`)).toBe(true);
    expect(kmsCalls.filter((c) => c.url.includes(PQ_VERSION)).every((c) => c.token === `token-for-${PQ_SA}`)).toBe(true);
    expect(new Set(kmsCalls.map((c) => c.token)).size).toBe(2);
    // The runtime's own token is never presented to Cloud KMS.
    expect(kmsCalls.some((c) => c.token === 'runtime-token')).toBe(false);
  });

  it('sends the raw message with its checksum and asks for the NIST_PQC public key', async () => {
    const fake = await createFakeKms();
    const seen: any[] = [];
    const inner = fake.fetch;
    fake.fetch = (url, init) => { if (url.endsWith(':asymmetricSign')) seen.push(JSON.parse(String(init?.body))); return inner(url, init); };
    const { signer } = await createGcpKmsHybridSigner(options(fake));
    await signer.signMlDsa65(message);
    expect(seen[0]).toEqual({ data: Buffer.from(message).toString('base64'), dataCrc32c: String(crc32c(message)) });
    expect(fake.calls.some((c) => c.url.endsWith(`${PQ_VERSION}/publicKey?publicKeyFormat=NIST_PQC`))).toBe(true);
  });

  describe('the split is enforced before any key is touched', () => {
    const base = { ed25519: { keyVersion: ED_VERSION, serviceAccount: ED_SA }, mlDsa65: { keyVersion: PQ_VERSION, serviceAccount: PQ_SA } };
    it('accepts different projects and different service accounts', () => {
      expect(() => assertKmsKeysAreSplit(base)).not.toThrow();
    });
    it('accepts the same project with different key rings', () => {
      expect(() => assertKmsKeysAreSplit({ ...base, mlDsa65: { ...base.mlDsa65, keyVersion: PQ_VERSION.replace('atp-pq-test', 'atp-ed-test') } })).not.toThrow();
    });
    it('rejects both keys in one key ring', () => {
      const sameRing = ED_VERSION.replace('cryptoKeys/issuer', 'cryptoKeys/issuer-pq');
      expect(() => assertKmsKeysAreSplit({ ...base, mlDsa65: { ...base.mlDsa65, keyVersion: sameRing } })).toThrow(/different key rings/);
    });
    it('rejects one service account for both keys', () => {
      expect(() => assertKmsKeysAreSplit({ ...base, mlDsa65: { ...base.mlDsa65, serviceAccount: ED_SA } })).toThrow(/two different service accounts/);
    });
    it('rejects a key name that is not a pinned version', () => {
      expect(() => assertKmsKeysAreSplit({ ...base, ed25519: { ...base.ed25519, keyVersion: ED_VERSION.replace('/cryptoKeyVersions/1', '') } })).toThrow(/full resource name/);
    });
    it('makes no network call when the split is wrong', async () => {
      const fake = await createFakeKms();
      await expect(createGcpKmsHybridSigner({ ...options(fake), mlDsa65: { keyVersion: PQ_VERSION, serviceAccount: ED_SA } })).rejects.toThrow();
      expect(fake.calls).toHaveLength(0);
    });
  });

  describe('fails closed on anything unexpected from Cloud KMS', () => {
    const startFails = async (urlPart: string, change: (b: any) => any, expected: RegExp) => {
      const fake = await createFakeKms();
      fake.tamper[urlPart] = change;
      await expect(createGcpKmsHybridSigner(options(fake))).rejects.toThrow(expected);
    };
    it('wrong Ed25519 algorithm', () => startFails(`${ED_VERSION}/publicKey`, (b) => ({ ...b, algorithm: 'EC_SIGN_P256_SHA256' }), /expected EC_SIGN_ED25519/));
    it('the external-mu ML-DSA variant', () => startFails(`${PQ_VERSION}/publicKey`, (b) => ({ ...b, algorithm: 'PQ_SIGN_ML_DSA_65_EXTERNAL_MU' }), /expected PQ_SIGN_ML_DSA_65/));
    it('public key for another key version', () => startFails(`${PQ_VERSION}/publicKey`, (b) => ({ ...b, name: `${PQ_VERSION}9` }), /different key version/));
    it('corrupted public key', () => startFails(`${PQ_VERSION}/publicKey`, (b) => ({ ...b, publicKey: { ...b.publicKey, crc32cChecksum: '1' } }), /checksum/));
    it('denied impersonation', async () => {
      const fake = await createFakeKms();
      await expect(createGcpKmsHybridSigner({ ...options(fake), runtimeToken: async () => 'not-the-runtime' })).rejects.toThrow(/impersonating .* HTTP 401/);
    });

    const signFails = async (change: (b: any) => any, expected: RegExp, which: 'signEd25519' | 'signMlDsa65' = 'signMlDsa65') => {
      const fake = await createFakeKms();
      const { signer } = await createGcpKmsHybridSigner(options(fake));
      fake.tamper[':asymmetricSign'] = change;
      await expect(signer[which](message)).rejects.toThrow(expected);
    };
    it('signature from another key version', () => signFails((b) => ({ ...b, name: `${PQ_VERSION}9` }), /different key version/));
    it('data checksum not confirmed', () => signFails((b) => ({ ...b, verifiedDataCrc32c: false }), /did not confirm/));
    it('corrupted signature', () => signFails((b) => ({ ...b, signatureCrc32c: '1' }), /checksum/));
    it('signature that does not verify', () => signFails((b) => {
      const sig = Buffer.from(b.signature, 'base64'); sig[10] ^= 1;
      return { ...b, signature: sig.toString('base64'), signatureCrc32c: String(crc32c(sig)) };
    }, /did not verify/, 'signEd25519'));
    it('an ML-DSA signature made with a non-empty context', async () => {
      const fake = await createFakeKms();
      const { signer } = await createGcpKmsHybridSigner(options(fake));
      fake.mlDsaContext = new TextEncoder().encode('some-context');
      await expect(signer.signMlDsa65(message)).rejects.toThrow(/empty context/);
    });
    it('a message over the signing size limit', async () => {
      const fake = await createFakeKms();
      const { signer } = await createGcpKmsHybridSigner(options(fake));
      const before = fake.calls.length;
      await expect(signer.signMlDsa65(new Uint8Array(64 * 1024 + 1))).rejects.toThrow(/signing limit/);
      expect(fake.calls.length).toBe(before);
    });
    it('does not put the Cloud KMS response body in the error', async () => {
      const fake = await createFakeKms();
      const { signer } = await createGcpKmsHybridSigner(options(fake));
      fake.tamper[':asymmetricSign'] = () => { throw new Error('unreachable'); };
      const failing = await createGcpKmsHybridSigner({ ...options(fake), fetch: async (url, init) => (url.endsWith(':asymmetricSign') ? new Response('{"error":"resource detail"}', { status: 500 }) : fake.fetch(url, init)) });
      void signer;
      const error = await failing.signer.signEd25519(message).catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/HTTP 500/);
      expect((error as Error).message).not.toMatch(/resource detail/);
    });
  });
});
