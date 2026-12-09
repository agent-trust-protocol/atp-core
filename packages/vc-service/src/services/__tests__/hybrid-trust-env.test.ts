/** Configuration rules for the hybrid trust endpoints: key sources and the production requirements. */
import { loadHybridTrustEnv } from '../hybrid-trust-env.js';
import { verifyHybridDidDocument } from '../hybrid-credential.js';
import { createFakeKms, ED_VERSION, PQ_VERSION, ED_SA, PQ_SA } from '../../test-support/fake-gcp-kms.js';

const COMMON = {
  ATP_VC_SERVICE_JWT_SECRET: 'synthetic-test-jwt-secret-0123456789abcdef',
  ATP_TRUST_PUBLIC_BASE_URL: 'https://core.test.example/vc/trust',
  ATP_TRUST_ISSUER_DOMAIN: 'core-issuer.test.example',
  TRQP_ENDPOINT_URL: 'https://trqp.test.example',
  TRQP_AUTHORITY_ID: 'did:example:test-authority',
};
const ENV_KEYS = { ATP_TRUST_ISSUER_ED25519_SECRET_HEX: '11'.repeat(32), ATP_TRUST_ISSUER_MLDSA65_SEED_HEX: '22'.repeat(32) };
const KMS = {
  ATP_TRUST_KMS_ED25519_KEY_VERSION: ED_VERSION, ATP_TRUST_KMS_ED25519_SERVICE_ACCOUNT: ED_SA,
  ATP_TRUST_KMS_MLDSA65_KEY_VERSION: PQ_VERSION, ATP_TRUST_KMS_MLDSA65_SERVICE_ACCOUNT: PQ_SA,
};
const quiet = { warn: () => undefined, log: () => undefined };

describe('hybrid trust configuration', () => {
  it('is off when nothing is set', async () => {
    expect(await loadHybridTrustEnv({ NODE_ENV: 'production', TRQP_ENDPOINT_URL: 'https://trqp.test.example' })).toBeNull();
  });

  it('serves a hybrid-signed DID Document for the issuer', async () => {
    const env = (await loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS }, quiet))!;
    expect(env.issuerKeySource).toBe('env');
    expect(await verifyHybridDidDocument(env.issuerDidDocument, env.issuer.did)).toMatchObject({ valid: true });
    expect(env.resolveExternalDid).toBeDefined();
    expect(env.fetchExternalStatusList).toBeDefined();
  });

  it('can turn off resolution of other issuers', async () => {
    const env = (await loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS, ATP_TRUST_RESOLVE_EXTERNAL_ISSUERS: 'false' }, quiet))!;
    expect(env.resolveExternalDid).toBeUndefined();
    expect(env.fetchExternalStatusList).toBeUndefined();
  });

  describe('ATP_TRUST_EXPERIMENTAL_PQ_ALGS (experimental, pre-standard)', () => {
    it('is absent by default, so verification is ML-DSA-65 only', async () => {
      const env = (await loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS }, quiet))!;
      expect(env.experimentalPqAlgorithms).toBeUndefined();
    });
    it('accepts ML-DSA-87 when listed, and warns that it is pre-standard', async () => {
      const warnings: string[] = [];
      const env = (await loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS, ATP_TRUST_EXPERIMENTAL_PQ_ALGS: 'ML-DSA-65, ML-DSA-87,ML-DSA-87' }, { ...quiet, warn: (m) => warnings.push(m) }))!;
      expect(env.experimentalPqAlgorithms).toEqual(['ML-DSA-65', 'ML-DSA-87']);
      expect(warnings.join('\n')).toMatch(/EXPERIMENTAL.*pre-standard/);
      // This issuer keeps signing with ML-DSA-65.
      expect(env.issuer.mlDsa65VerificationMethod).toContain('#pq1_');
    });
    it('refuses an unknown parameter set', async () => {
      await expect(loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS, ATP_TRUST_EXPERIMENTAL_PQ_ALGS: 'ML-DSA-44' }, quiet)).rejects.toThrow(/ATP_TRUST_EXPERIMENTAL_PQ_ALGS/);
    });
    it('does not by itself turn the trust endpoints on', async () => {
      expect(await loadHybridTrustEnv({ ATP_TRUST_EXPERIMENTAL_PQ_ALGS: 'ML-DSA-87' }, quiet)).toBeNull();
    });
  });

  describe('with NODE_ENV=production', () => {
    const prod = { ...COMMON, NODE_ENV: 'production' };
    it('refuses issuer keys from environment variables', async () => {
      await expect(loadHybridTrustEnv({ ...prod, ...ENV_KEYS }, quiet)).rejects.toThrow(/refused when NODE_ENV=production/);
    });
    it('allows them only with the explicit flag, and warns', async () => {
      const warnings: string[] = [];
      const env = await loadHybridTrustEnv({ ...prod, ...ENV_KEYS, ATP_TRUST_ALLOW_ENV_ISSUER_KEYS: 'true' }, { ...quiet, warn: (m) => warnings.push(m) });
      expect(env).not.toBeNull();
      expect(warnings.join('\n')).toMatch(/SECURITY WARNING/);
    });
    it('does not warn outside production', async () => {
      const warnings: string[] = [];
      await loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS }, { ...quiet, warn: (m) => warnings.push(m) });
      expect(warnings).toHaveLength(0);
    });
    it('refuses a public base URL that is not https', async () => {
      await expect(loadHybridTrustEnv({ ...prod, ...ENV_KEYS, ATP_TRUST_ALLOW_ENV_ISSUER_KEYS: 'true', ATP_TRUST_PUBLIC_BASE_URL: 'http://core.test.example/vc/trust' }, quiet)).rejects.toThrow(/ATP_TRUST_PUBLIC_BASE_URL: must be an https URL/);
    });
    it('refuses a TRQP endpoint that is not https', async () => {
      await expect(loadHybridTrustEnv({ ...prod, ...ENV_KEYS, ATP_TRUST_ALLOW_ENV_ISSUER_KEYS: 'true', TRQP_ENDPOINT_URL: 'http://trqp.test.example' }, quiet)).rejects.toThrow(/TRQP_ENDPOINT_URL: must be an https URL/);
    });
    it('reports every problem at once', async () => {
      const error = await loadHybridTrustEnv({ ...prod, ...ENV_KEYS, ATP_TRUST_PUBLIC_BASE_URL: 'http://core.test.example', TRQP_ENDPOINT_URL: 'http://trqp.test.example' }, quiet).catch((e: Error) => e.message);
      expect(error).toMatch(/refused when NODE_ENV=production/);
      expect(error).toMatch(/ATP_TRUST_PUBLIC_BASE_URL/);
      expect(error).toMatch(/TRQP_ENDPOINT_URL/);
    });
    it('starts with Cloud KMS keys and no flag', async () => {
      const fake = await createFakeKms();
      const env = (await loadHybridTrustEnv({ ...prod, ...KMS }, { ...quiet, kmsFetch: fake.fetch }))!;
      expect(env.issuerKeySource).toBe('gcp-kms');
      expect(env.issuer.did).toMatch(/^did:atp:core-issuer\.test\.example:trust:e1_.{43}:pq1_.{43}$/);
      expect(await verifyHybridDidDocument(env.issuerDidDocument, env.issuer.did)).toMatchObject({ valid: true });
    });
  });

  describe('key source rules', () => {
    it('http is still allowed outside production (sandbox)', async () => {
      expect(await loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS, ATP_TRUST_PUBLIC_BASE_URL: 'http://127.0.0.1:1/vc/trust', TRQP_ENDPOINT_URL: 'http://127.0.0.1:1' }, quiet)).not.toBeNull();
    });
    it('refuses both sources at once', async () => {
      await expect(loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS, ...KMS }, quiet)).rejects.toThrow(/one source only/);
    });
    it('refuses a partial Cloud KMS configuration', async () => {
      const { ATP_TRUST_KMS_MLDSA65_SERVICE_ACCOUNT: _omit, ...partial } = KMS;
      await expect(loadHybridTrustEnv({ ...COMMON, ...partial }, quiet)).rejects.toThrow(/ATP_TRUST_KMS_MLDSA65_SERVICE_ACCOUNT: required/);
    });
    it('refuses a partial environment-key configuration', async () => {
      await expect(loadHybridTrustEnv({ ...COMMON, ATP_TRUST_ISSUER_ED25519_SECRET_HEX: '11'.repeat(32) }, quiet)).rejects.toThrow(/ATP_TRUST_ISSUER_MLDSA65_SEED_HEX: required/);
    });
    it('refuses Cloud KMS keys that are not split', async () => {
      const fake = await createFakeKms();
      await expect(loadHybridTrustEnv({ ...COMMON, ...KMS, ATP_TRUST_KMS_MLDSA65_SERVICE_ACCOUNT: ED_SA }, { ...quiet, kmsFetch: fake.fetch })).rejects.toThrow(/two different service accounts/);
    });
    it('refuses a source that contradicts the variables set', async () => {
      await expect(loadHybridTrustEnv({ ...COMMON, ...ENV_KEYS, ATP_TRUST_ISSUER_KEY_SOURCE: 'gcp-kms' }, quiet)).rejects.toThrow(/required when the issuer key source is "gcp-kms"/);
    });
  });
});
