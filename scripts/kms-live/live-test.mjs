// Live Cloud KMS issuance and verification, run INSIDE the vc-service image against its built code.
// Inputs (environment): RUNTIME_TOKEN (short-lived caller token), ED_VERSION, PQ_VERSION, ED_SA, PQ_SA, OUT_DIR.
import { writeFileSync } from 'node:fs';
import { createGcpKmsHybridSigner, impersonatedTokenSource, crc32c } from './dist/services/gcp-kms-signer.js';
import { TrustCredentialService } from './dist/services/trust-credential.js';
import { ATP_CONTEXT_TERM, hybridIssuerVerificationMethods, signHybridDidDocument, verifyHybridDidDocument } from './dist/services/hybrid-credential.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

const { RUNTIME_TOKEN, ED_VERSION, PQ_VERSION, ED_SA, PQ_SA, OUT_DIR = '/out' } = process.env;
const results = []; const startedAt = new Date().toISOString();
const record = (id, title, expected, actual, extra = {}) => { const pass = String(expected) === String(actual); results.push({ id, title, expected: String(expected), actual: String(actual), verdict: pass ? 'pass' : 'FAIL', ...extra }); console.log(`${pass ? 'pass' : 'FAIL'}  ${id.padEnd(4)} ${title}\n          expected=${expected} | actual=${actual}`); };
const attempt = async (f) => { try { return await f(); } catch (e) { return `ERROR: ${e.message}`; } };
const runtime = async () => RUNTIME_TOKEN;
const save = (name, value) => writeFileSync(`${OUT_DIR}/${name}`, typeof value === 'string' ? value : JSON.stringify(value, null, 2));

// 1. Build the signer: reads both public keys through two impersonated identities and derives the issuer DID.
const built = await attempt(() => createGcpKmsHybridSigner({ domain: 'kms-live-test.sandbox.example', path: ['trust'], ed25519: { keyVersion: ED_VERSION, serviceAccount: ED_SA }, mlDsa65: { keyVersion: PQ_VERSION, serviceAccount: PQ_SA }, runtimeToken: runtime }));
record('K1', 'Signer starts against real Cloud KMS (both public keys read, DID derived)', 'started', typeof built === 'string' ? built : 'started');
if (typeof built === 'string') { save('kms-live-results.json', { startedAt, results }); process.exit(1); }
const { signer, ed25519PublicKey, mlDsa65PublicKey } = built;
record('K2', 'Public key sizes: Ed25519 32 bytes, ML-DSA-65 1952 bytes', '32,1952', `${ed25519PublicKey.length},${mlDsa65PublicKey.length}`);
const methods = hybridIssuerVerificationMethods(signer.did, ed25519PublicKey, mlDsa65PublicKey);

// 2. The assumption Google's documentation does not state: ML-DSA is signed with an EMPTY context.
const probe = new TextEncoder().encode('ATP PR15 live KMS probe (synthetic)');
const pqSig = await attempt(() => signer.signMlDsa65(probe));
record('K3', 'ML-DSA-65 signature from Cloud KMS verifies with an EMPTY context (signer self-check)', 'verified', typeof pqSig === 'string' ? pqSig : 'verified');
if (typeof pqSig !== 'string') {
  record('K4', 'Same signature, raw 3309 bytes', '3309', pqSig.length);
  record('K5', 'Same signature does NOT verify with a non-empty context', 'false', ml_dsa65.verify(pqSig, probe, mlDsa65PublicKey, { context: new TextEncoder().encode('x') }));
  const again = await signer.signMlDsa65(probe);
  record('K6', 'Signing is hedged: the same message gives a different signature', 'different', Buffer.from(again).equals(Buffer.from(pqSig)) ? 'identical' : 'different');
}
const edSig = await attempt(() => signer.signEd25519(probe));
record('K7', 'Ed25519 signature from Cloud KMS verifies and is raw 64 bytes', '64', typeof edSig === 'string' ? edSig : edSig.length);

// 3. Genuine issuance with KMS keys, and verification with public keys only.
const service = new TrustCredentialService(null);
const listUrl = 'https://kms-live-test.sandbox.example/vc/trust/status/1';
const suspensionUrl = 'https://kms-live-test.sandbox.example/vc/trust/status/1-suspension';
const credential = await attempt(() => service.issueTrustCredential({ subjectDid: 'did:atp:agents.sandbox.example:kms-live', trustLevel: 'verified', trustScore: 4, issuer: signer, status: { statusListCredential: listUrl, statusListIndex: 21 }, suspension: { statusListCredential: suspensionUrl, statusListIndex: 21 } }));
const statusList = await attempt(() => service.issueStatusList({ id: listUrl, issuer: signer, validForSeconds: 86400 }));
const revokedList = await attempt(() => service.issueStatusList({ id: listUrl, issuer: signer, revokedIndexes: [21], validForSeconds: 86400 }));
const suspensionList = await attempt(() => service.issueStatusList({ id: suspensionUrl, issuer: signer, statusPurpose: 'suspension', validForSeconds: 86400 }));
const didDocument = await attempt(() => signHybridDidDocument({ '@context': ['https://www.w3.org/ns/did/v1', ATP_CONTEXT_TERM], id: signer.did, verificationMethod: methods.verificationMethod, authentication: methods.assertionMethod, assertionMethod: methods.assertionMethod }, signer));
record('K8', 'Trust Credential, revocation lists, suspension list and DID Document issued with KMS keys', 'issued', [credential, statusList, revokedList, suspensionList, didDocument].every((x) => typeof x !== 'string') ? 'issued' : [credential, statusList, revokedList, suspensionList, didDocument].filter((x) => typeof x === 'string').join('; '));
if (typeof credential !== 'string' && typeof statusList !== 'string' && typeof didDocument !== 'string' && typeof revokedList !== 'string' && typeof suspensionList !== 'string') {
  const unsecured = Object.fromEntries(Object.entries(didDocument).filter(([k]) => k !== 'proof' && k !== 'atp:hybridSignature'));
  record('K9', 'DID Document payload is over 4 KB and was signed (relevant to providers with a smaller raw limit)', 'true', Buffer.byteLength(JSON.stringify(unsecured)) > 4096);
  const offline = (list) => new TrustCredentialService(null, { resolveDid: (d) => (d === signer.did ? didDocument : undefined), fetchStatusList: (url) => (url === listUrl ? list : url === suspensionUrl ? suspensionList : undefined), isAuthorizedIssuer: (d) => d === signer.did, notBeforeSkewSeconds: 60 });
  record('K10', 'DID Document verifies (both signatures, both fingerprints), no key service involved', 'ACCEPT', (await verifyHybridDidDocument(didDocument, signer.did)).code);
  const ok = await offline(statusList).verifyPresentedTrustCredential(credential);
  record('K11', 'Credential verifies end to end with public material only', 'true', ok.valid, { detail: ok.error });
  const revoked = await offline(revokedList).verifyPresentedTrustCredential(credential);
  record('K12', 'Same credential against the list that revokes it', 'REVOKED', revoked.code);
  const tampered = structuredClone(credential); tampered.credentialSubject.trustLevel = 'enterprise';
  record('K13', 'Changed trust level', 'BOTH_SIGNATURES_INVALID', (await offline(statusList).verifyPresentedTrustCredential(tampered)).code);
  const { 'atp:hybridSignature': _pq, ...classicalOnly } = credential;
  record('K14', 'ML-DSA-65 signature removed', 'MISSING_HYBRID_SIGNATURE', (await offline(statusList).verifyPresentedTrustCredential(classicalOnly)).code);
  const { proof: _ed, ...pqOnly } = credential;
  record('K15', 'Ed25519 proof removed', 'MISSING_DATA_INTEGRITY_PROOF', (await offline(statusList).verifyPresentedTrustCredential(pqOnly)).code);
  save('trust-credential.json', credential); save('status-list.json', statusList); save('status-list-revoking.json', revokedList); save('status-list-suspension.json', suspensionList); save('issuer-did-document.json', didDocument);
  save('public-keys.json', { issuerDid: signer.did, ed25519PublicKeyHex: Buffer.from(ed25519PublicKey).toString('hex'), mlDsa65PublicKeyBase64: Buffer.from(mlDsa65PublicKey).toString('base64'), ed25519KeyVersion: ED_VERSION, mlDsa65KeyVersion: PQ_VERSION });
}

// 4. The split, enforced by Google: each identity can use only its own key.
const call = async (token, version) => { const r = await fetch(`https://cloudkms.googleapis.com/v1/${version}:asymmetricSign`, { method: 'POST', headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ data: Buffer.from(probe).toString('base64'), dataCrc32c: String(crc32c(probe)) }) }); return r.status; };
const edToken = impersonatedTokenSource(runtime, ED_SA); const pqToken = impersonatedTokenSource(runtime, PQ_SA);
record('K16', 'Ed25519 identity asks the ML-DSA-65 key to sign', '403', await attempt(() => call(edToken, PQ_VERSION)));
record('K17', 'ML-DSA-65 identity asks the Ed25519 key to sign', '403', await attempt(() => call(pqToken, ED_VERSION)));
record('K18', 'Each identity signs with its own key (control)', '200,200', `${await attempt(() => call(edToken, ED_VERSION))},${await attempt(() => call(pqToken, PQ_VERSION))}`);

// 5. Latency, measured from this container to Cloud KMS (includes the local verify-after-sign).
const stats = (xs) => { xs.sort((a, b) => a - b); const q = (p) => +xs[Math.min(xs.length - 1, Math.floor(p * xs.length))].toFixed(1); return { n: xs.length, p50_ms: q(0.5), p95_ms: q(0.95), max_ms: +xs[xs.length - 1].toFixed(1) }; };
const time = async (n, f) => { const xs = []; for (let i = 0; i < n; i++) { const t = performance.now(); await f(); xs.push(performance.now() - t); } return stats(xs); };
const latency = { ed25519_sign: await time(30, () => signer.signEd25519(probe)), mldsa65_sign: await time(30, () => signer.signMlDsa65(probe)), issue_trust_credential: await time(20, () => service.issueTrustCredential({ subjectDid: 'did:atp:agents.sandbox.example:kms-live', trustLevel: 'verified', issuer: signer, status: { statusListCredential: listUrl, statusListIndex: 22 } })) };
const burst = performance.now(); await Promise.all(Array.from({ length: 20 }, () => service.issueTrustCredential({ subjectDid: 'did:atp:agents.sandbox.example:kms-live', trustLevel: 'verified', issuer: signer, status: { statusListCredential: listUrl, statusListIndex: 23 } })));
latency.issue_20_concurrent_total_ms = +(performance.now() - burst).toFixed(1);
console.log('latency', JSON.stringify(latency));
const failed = results.filter((r) => r.verdict !== 'pass').length;
save('kms-live-results.json', { startedAt, finishedAt: new Date().toISOString(), node: process.version, arch: process.arch, issuerDid: signer.did, keyVersions: { ed25519: ED_VERSION, mlDsa65: PQ_VERSION }, serviceAccounts: { ed25519: ED_SA, mlDsa65: PQ_SA }, results, latency, summary: `${results.length - failed} pass, ${failed} fail` });
console.log(`\n${results.length - failed} pass, ${failed} fail`);
process.exit(failed ? 1 : 0);
