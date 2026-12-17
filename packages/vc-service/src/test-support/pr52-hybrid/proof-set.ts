/**
 * EXPERIMENTAL TEST SUPPORT. Not a product surface, not exported by the service.
 *
 * Data Integrity proofs and proof sets for the "ATP Hybrid over PR #52" harness
 * (w3c-cg/ai-agent-protocol pull 52, VC Profile `anp.authorization.vc.v1-draft2`).
 *
 * Interop mode: a document carries a PROOF SET, one `eddsa-jcs-2022` proof and
 * one ML-DSA proof, each made independently over the document without `proof`.
 * A PR #52 verifier reads the Ed25519 proof; an ATP Hybrid verifier requires both.
 *
 * This is NOT the profile in services/hybrid-credential.ts. That one (w3c-cg/atp
 * PR #15) carries ML-DSA as a detached JWS in `atp:hybridSignature`, binds both
 * keys to a path-type did:atp and rejects a `proof` array. It cannot secure a
 * `did:wba` PR #52 credential as written, so this harness has its own signer.
 *
 * ML-DSA leg, what is standard and what is not:
 *  - The algorithm follows `mldsa44-jcs-2024` in W3C "Quantum-Resistant
 *    Cryptosuites v1.0" (First Public Working Draft, 16 June 2026): JCS the proof
 *    configuration and the document, SHA-256 each, sign the two digests joined
 *    (configuration first), encode `proofValue` as multibase base64url ("u").
 *  - That draft defines a JCS suite for ML-DSA-44 ONLY. `mldsa65-jcs-2024` and
 *    `mldsa87-jcs-2024` below are PLACEHOLDER names made by analogy. They are not
 *    registered anywhere. SHA-256 for the 65 and 87 parameter sets is likewise an
 *    assumption carried over from the 44 suite.
 *  - The draft expresses keys as Multikey. This harness uses RFC 9964 AKP JWKs in
 *    `JsonWebKey` verification methods, as the rest of this package does.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58 } from '@scure/base';
import { jcsCanonicalize } from '../../utils/jcs.js';

export type Json = Record<string, any>;

export const EDDSA_SUITE = 'eddsa-jcs-2022';
/** PLACEHOLDER identifiers. See the header. */
export const MLDSA65_SUITE = 'mldsa65-jcs-2024';
export const MLDSA87_SUITE = 'mldsa87-jcs-2024';
export type PqCryptosuite = typeof MLDSA65_SUITE | typeof MLDSA87_SUITE;
export type Cryptosuite = typeof EDDSA_SUITE | PqCryptosuite;

export const PQ_SUITES: Record<PqCryptosuite, { jwkAlg: 'ML-DSA-65' | 'ML-DSA-87'; publicKeyBytes: number; signatureBytes: number; scheme: typeof ml_dsa65 }> = {
  [MLDSA65_SUITE]: { jwkAlg: 'ML-DSA-65', publicKeyBytes: 1952, signatureBytes: 3309, scheme: ml_dsa65 },
  [MLDSA87_SUITE]: { jwkAlg: 'ML-DSA-87', publicKeyBytes: 2592, signatureBytes: 4627, scheme: ml_dsa87 },
};
export const isPqSuite = (suite: unknown): suite is PqCryptosuite =>
  typeof suite === 'string' && Object.prototype.hasOwnProperty.call(PQ_SUITES, suite);

/** `proofValue` encoding of the ML-DSA leg. The W3C draft says base64url; base58btc is measured for comparison only. */
export type PqEncoding = 'base64url' | 'base58btc';

export interface ProofSigner {
  cryptosuite: Cryptosuite;
  /** DID URL of the verification method. */
  verificationMethod: string;
  /** Raw signature over the suite's hash data. */
  sign(hashData: Uint8Array): Promise<Uint8Array>;
}

export interface ProofOptions {
  proofPurpose: 'assertionMethod' | 'authentication';
  created: string;
  domain?: string;
  challenge?: string;
  pqEncoding?: PqEncoding;
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

/** SHA-256(JCS(proof configuration)) || SHA-256(JCS(document without proof)). Same shape for every suite here. */
export function hashData(documentWithoutProof: Json, proofConfig: Json): Uint8Array {
  const a = sha256(utf8(jcsCanonicalize(proofConfig)));
  const b = sha256(utf8(jcsCanonicalize(documentWithoutProof)));
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function withoutProof(doc: Json): Json {
  const { proof: _proof, ...rest } = doc;
  return rest;
}

/** The proofs of a document as a list, whether it carries one proof or a proof set. */
export function proofsOf(doc: Json): unknown[] {
  if (doc.proof === undefined) return [];
  return Array.isArray(doc.proof) ? doc.proof : [doc.proof];
}

/** In-memory Ed25519 signer. Synthetic keys only. */
export function ed25519Signer(secretKey: Uint8Array, verificationMethod: string): ProofSigner {
  return { cryptosuite: EDDSA_SUITE, verificationMethod, sign: (m) => ed25519.signAsync(m, secretKey) };
}

/**
 * In-memory ML-DSA signer. Deterministic (no extra entropy) so that fixtures,
 * and therefore the measured sizes, are byte-stable between runs. A production
 * signer keeps the library's hedged default.
 */
export function mlDsaSigner(suite: PqCryptosuite, secretKey: Uint8Array, verificationMethod: string): ProofSigner {
  return {
    cryptosuite: suite,
    verificationMethod,
    sign: async (m) => PQ_SUITES[suite].scheme.sign(m, secretKey, { extraEntropy: false }),
  };
}

/** One Data Integrity proof over `unsecured` (which must not carry `proof`). */
export async function createProof(unsecured: Json, signer: ProofSigner, options: ProofOptions): Promise<Json> {
  if ('proof' in unsecured) throw new Error('pass the document without its proof');
  const proofConfig: Json = {
    type: 'DataIntegrityProof',
    cryptosuite: signer.cryptosuite,
    created: options.created,
    verificationMethod: signer.verificationMethod,
    proofPurpose: options.proofPurpose,
  };
  // eddsa-jcs-2022, Create Proof step 2: the proof carries the document's @context.
  if (unsecured['@context'] !== undefined) proofConfig['@context'] = unsecured['@context'];
  if (options.domain !== undefined) proofConfig.domain = options.domain;
  if (options.challenge !== undefined) proofConfig.challenge = options.challenge;
  const signature = await signer.sign(hashData(unsecured, proofConfig));
  let proofValue: string;
  if (signer.cryptosuite === EDDSA_SUITE || options.pqEncoding === 'base58btc') {
    proofValue = `z${base58.encode(signature)}`;
  } else {
    proofValue = `u${b64u(signature)}`;
  }
  return { ...proofConfig, proofValue };
}

/**
 * Secure a document. One signer gives a single `proof` object, exactly the
 * PR #52 shape. Several give a proof set (an array); every proof is made over
 * the same document without `proof`, so any one can be removed without
 * invalidating the others. That is what makes interop mode work, and also why a
 * hybrid verifier has to pin its profile: nothing in the document stops a strip.
 */
export async function secure(unsecured: Json, signers: ProofSigner[], options: ProofOptions): Promise<Json> {
  if (signers.length === 0) throw new Error('at least one signer is required');
  const proofs: Json[] = [];
  for (const signer of signers) proofs.push(await createProof(unsecured, signer, options));
  return { ...unsecured, proof: proofs.length === 1 ? proofs[0] : proofs };
}

export type ProofCheck = 'VALID' | 'INVALID' | 'KEY_MISMATCH' | 'MALFORMED';

/**
 * Check one proof of `securedDoc` against a public JWK. Never throws.
 * `KEY_MISMATCH` means the key is not of the kind the cryptosuite names, so a
 * document cannot pick a parameter set the key was not made for.
 */
export async function checkProof(securedDoc: Json, proof: Json, publicKeyJwk: Json): Promise<ProofCheck> {
  try {
    const { proofValue, ...proofConfig } = proof;
    if (typeof proofValue !== 'string' || proofValue.length < 2) return 'MALFORMED';
    let document = withoutProof(securedDoc);
    // eddsa-jcs-2022, Verify Proof: a proof @context must prefix the document's and then stands in for it.
    const proofContext = proofConfig['@context'];
    if (proofContext !== undefined) {
      const docContext = document['@context'];
      if (!Array.isArray(docContext) || !Array.isArray(proofContext) || proofContext.length === 0) return 'MALFORMED';
      if (JSON.stringify(docContext.slice(0, proofContext.length)) !== JSON.stringify(proofContext)) return 'INVALID';
      document = { ...document, '@context': proofContext };
    }
    let signature: Uint8Array;
    if (proofValue[0] === 'z') signature = base58.decode(proofValue.slice(1));
    else if (proofValue[0] === 'u' && /^[A-Za-z0-9_-]+$/.test(proofValue.slice(1))) signature = new Uint8Array(Buffer.from(proofValue.slice(1), 'base64url'));
    else return 'MALFORMED';
    const data = hashData(document, proofConfig);

    if (proof.cryptosuite === EDDSA_SUITE) {
      // Ed25519 proofs are base58btc only, as eddsa-jcs-2022 requires.
      if (proofValue[0] !== 'z') return 'MALFORMED';
      if (publicKeyJwk.kty !== 'OKP' || publicKeyJwk.crv !== 'Ed25519' || typeof publicKeyJwk.x !== 'string') return 'KEY_MISMATCH';
      const publicKey = new Uint8Array(Buffer.from(publicKeyJwk.x, 'base64url'));
      if (publicKey.length !== 32 || signature.length !== 64) return 'MALFORMED';
      return (await ed25519.verifyAsync(signature, data, publicKey)) ? 'VALID' : 'INVALID';
    }
    if (isPqSuite(proof.cryptosuite)) {
      const parameters = PQ_SUITES[proof.cryptosuite];
      if (publicKeyJwk.kty !== 'AKP' || publicKeyJwk.alg !== parameters.jwkAlg || typeof publicKeyJwk.pub !== 'string') return 'KEY_MISMATCH';
      const publicKey = new Uint8Array(Buffer.from(publicKeyJwk.pub, 'base64url'));
      if (publicKey.length !== parameters.publicKeyBytes || signature.length !== parameters.signatureBytes) return 'MALFORMED';
      return parameters.scheme.verify(signature, data, publicKey) ? 'VALID' : 'INVALID';
    }
    return 'MALFORMED';
  } catch {
    return 'INVALID';
  }
}
