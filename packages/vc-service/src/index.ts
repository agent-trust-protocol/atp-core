import express from 'express';
import cors from 'cors';
import { StorageService } from './services/storage.js';
import { CredentialService } from './services/credential.js';
import { CredentialController } from './controllers/credential.js';
import { DatabaseConfig, resolveDatabaseTls } from '@atp/shared';
import { config } from './config.js';
import { createHybridTrustModule } from './controllers/hybrid-trust.js';
import { loadHybridTrustEnv } from './services/hybrid-trust-env.js';
import { PgHybridTrustStore } from './services/hybrid-trust-store.js';
import { Pool } from 'pg';

const app = express();

app.use(cors());
app.use(express.json());

// PostgreSQL configuration
const dbConfig: DatabaseConfig = {
  connectionString: config.DATABASE_URL,
  ssl: config.NODE_ENV === 'production',
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
};

const storage = new StorageService(dbConfig);
const credentialService = new CredentialService(storage);
const credentialController = new CredentialController(credentialService);

app.post('/vc/issue', (req, res) => credentialController.issue(req, res));
app.post('/vc/verify', (req, res) => credentialController.verify(req, res));
app.post('/vc/revoke/:credentialId', (req, res) => credentialController.revoke(req, res));
app.post('/vc/schemas', (req, res) => credentialController.registerSchema(req, res));
app.get('/vc/schemas/:schemaId', (req, res) => credentialController.getSchema(req, res));
app.get('/vc/schemas', (req, res) => credentialController.listSchemas(req, res));

app.get('/health', async (req, res) => {
  try {
    const dbHealth = await storage.healthCheck();
    res.json({ 
      status: dbHealth.healthy ? 'healthy' : 'unhealthy', 
      service: 'vc-service',
      database: dbHealth
    });
  } catch (error) {
    res.status(500).json({ 
      status: 'unhealthy', 
      service: 'vc-service',
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// Initialize storage and start server
async function startServer() {
  try {
    await storage.initialize();

    // Hybrid trust credentials (w3c-cg/atp PR #15). Mounted only when fully
    // configured; a partial configuration throws here and stops startup.
    const trustEnv = await loadHybridTrustEnv(process.env);
    if (trustEnv) {
      // Same TLS rules as the main pool: verified by default, one shared opt-out.
      const trustPool = new Pool({ connectionString: config.DATABASE_URL, ssl: resolveDatabaseTls(config.NODE_ENV === 'production'), max: 5 });
      const trustStore = new PgHybridTrustStore(trustPool);
      await trustStore.assertReady();
      const trust = createHybridTrustModule({ ...trustEnv, store: trustStore });
      app.use('/vc/trust', trust.router);
      console.log(`Hybrid trust endpoints mounted at /vc/trust for issuer ${trustEnv.issuer.did} (issuer keys: ${trustEnv.issuerKeySource})`);
    } else {
      console.log('Hybrid trust endpoints not configured; /vc/trust is not mounted');
    }
    console.log('Database connection established');
    
    app.listen(config.PORT, () => {
      console.log(`VC Service running on port ${config.PORT}`);
    });
  } catch (error) {
    console.error('Failed to start VC Service:', error);
    process.exit(1);
  }
}

startServer();

export { StorageService, CredentialService, CredentialController };
export { VcServiceCredentialVerifier } from './services/credential-verifier.js';
export { TrustCredentialService } from './services/trust-credential.js';
export type { HybridTrustConfig, IssueTrustCredentialRequest, IssueStatusListRequest, PresentedTrustCredentialResult } from './services/trust-credential.js';
export {
  signHybridCredential,
  verifyHybridCredential,
  verifyHybridTrustCredential,
  buildStatusListCredential,
  buildTrustCredentialStatus,
  hybridIssuerVerificationMethods,
  parseJsonRejectingDuplicates,
} from './services/hybrid-credential.js';
export type { HybridIssuerKeys, HybridVerificationResult, HybridRejectCode, TrustStatusPurpose, TrustStatusLocation } from './services/hybrid-credential.js';
export { createTrqpIssuerAuthorizer } from './services/trqp-authorizer.js';
export type { TrqpAuthorizerOptions } from './services/trqp-authorizer.js';
export { createHybridTrustModule, TRUST_SCOPE_ISSUE, TRUST_SCOPE_VERIFY, TRUST_SCOPE_REVOKE } from './controllers/hybrid-trust.js';
export type { HybridTrustModuleOptions } from './controllers/hybrid-trust.js';
export { InMemoryHybridTrustStore, PgHybridTrustStore } from './services/hybrid-trust-store.js';
export type { HybridTrustStore, StatusAllocation } from './services/hybrid-trust-store.js';
export { loadHybridTrustEnv } from './services/hybrid-trust-env.js';
export { localHybridSigner, signHybridDidDocument, verifyHybridDidDocument } from './services/hybrid-credential.js';
export type { HybridIssuerSigner } from './services/hybrid-credential.js';
// EXPERIMENTAL, PRE-STANDARD: ML-DSA-87 under the hybrid profile, opt-in only (w3c-cg/atp #12).
export {
  DEFAULT_HYBRID_PQ_ALGORITHMS,
  HYBRID_PQ_ALGORITHMS,
  isHybridPqAlgorithm,
  experimentalMlDsa87PublicJwk,
  experimentalMlDsa87Pq1Fingerprint,
  experimentalMlDsa87IssuerVerificationMethods,
  localExperimentalMlDsa87HybridSigner,
} from './services/hybrid-credential.js';
export type { HybridPqAlgorithm, ExperimentalMlDsa87HybridSigner, ExperimentalMlDsa87IssuerKeys, AnyHybridIssuer } from './services/hybrid-credential.js';
export { createGcpKmsHybridSigner, assertKmsKeysAreSplit } from './services/gcp-kms-signer.js';
export type { GcpKmsHybridSignerOptions } from './services/gcp-kms-signer.js';
export { createDidAtpResolver, createStatusListFetcher, didAtpToUrl } from './services/did-atp-resolver.js';
export type { DidAtpResolverOptions } from './services/did-atp-resolver.js';
