/**
 * EXPERIMENTAL TEST SUPPORT. Deterministic fixtures for the PR #52 hybrid harness.
 *
 * Every key is derived from a fixed label, Ed25519 is deterministic by design and
 * the ML-DSA signer here runs without extra entropy, so every document, and every
 * measured size, is byte-identical between runs and machines. Synthetic keys only.
 *
 * Credential shapes follow PR #52's own examples (w3c-cg/ai-agent-protocol pull 52,
 * Section 11.8, commit 42fcb59): the purchasing Delegation credential and the HR
 * Organization Role credential, `did:wba` DIDs, `#assert-1` / `#auth-1` methods,
 * one Bitstring status entry. PR #52 does not define the organization identity
 * credential a verifier may ask for; the two attached credentials below are
 * plausible stand-ins and are labelled as such.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { atpE1Fingerprint } from '@atpdeveloper/did-atp';
import { buildStatusListCredential, ed25519PublicJwk, experimentalMlDsa87PublicJwk, mlDsa65PublicJwk } from '../../services/hybrid-credential.js';
import {
  ed25519Signer, mlDsaSigner, secure, MLDSA65_SUITE, MLDSA87_SUITE,
  type Json, type PqCryptosuite, type PqEncoding, type ProofSigner,
} from './proof-set.js';
import {
  ANP_AUTHORIZATION_CONTEXT, DELEGATION_TYPE, PR52_PROFILE, ROLE_TYPE, VC_V2_CONTEXT,
  TransactionStore, type PresentationTransaction, type VerifierContext, type VerifierPolicy,
} from './verifier.js';

export const NOW = new Date('2026-12-16T12:00:00Z');
export const VERIFIER_DOMAIN = 'https://supplier.example';
export const ORDERS_RESOURCE = 'https://supplier.example/api/orders';
export const STATUS_LIST_URL = 'https://corp.example/credentials/status/3';
export const REGISTRY_STATUS_LIST_URL = 'https://registry.example/credentials/status/1';
export const ORG_IDENTITY_TYPE = 'OrganizationIdentityCredential';
export const SUPPLIER_QUALIFICATION_TYPE = 'SupplierQualificationCredential';
export const PURCHASE_ORDER_ACTION = 'https://vocab.example/purchasing#placePurchaseOrder';

const seed = (label: string): Uint8Array => sha256(new TextEncoder().encode(`SYNTHETIC atp-core pr52-hybrid ${label}`));
export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** What a party signs with. 'classical' is PR #52 as written; the others add an ML-DSA proof to the set. */
export type Securing = 'classical' | 'hybrid65' | 'hybrid87';
const PQ_SUITE_FOR: Record<Exclude<Securing, 'classical'>, PqCryptosuite> = { hybrid65: MLDSA65_SUITE, hybrid87: MLDSA87_SUITE };

export interface Party {
  did: string;
  /** DID document as resolved now. Tests replace it to model rotation and key removal. */
  didDocument: Json;
  signers(relationship: 'assertionMethod' | 'authentication', securing: Securing): ProofSigner[];
}

/**
 * A did:wba party with separate keys per algorithm and per relationship
 * (key separation: no key is used for two algorithms or two purposes).
 * `generation` gives a rotated key set under the same DID.
 */
export async function makeParty(host: string, path: string, generation = 1, bindingGeneration = 1): Promise<Party> {
  const name = `${host}/${path}`;
  // The e1_ segment binds the DID to its first Ed25519 key, so rotating keys keeps the DID.
  const bindingPublic = await ed25519.getPublicKeyAsync(seed(`${name} assert ed25519 g${bindingGeneration}`));
  const did = `did:wba:${host}:${path}:${atpE1Fingerprint(bindingPublic)}`;
  const verificationMethod: Json[] = [];
  const keys: Record<string, { id: string; signer: ProofSigner }> = {};
  for (const [relationship, short] of [['assertionMethod', 'assert'], ['authentication', 'auth']] as const) {
    const edSecret = seed(`${name} ${short} ed25519 g${generation}`);
    const edId = `${did}#${short}-${generation}`;
    verificationMethod.push({ id: edId, type: 'JsonWebKey', controller: did, publicKeyJwk: ed25519PublicJwk(await ed25519.getPublicKeyAsync(edSecret)) });
    keys[`${relationship}/classical`] = { id: edId, signer: ed25519Signer(edSecret, edId) };

    const pq65 = ml_dsa65.keygen(seed(`${name} ${short} ml-dsa-65 g${generation}`));
    const id65 = `${did}#${short}-pq65-${generation}`;
    verificationMethod.push({ id: id65, type: 'JsonWebKey', controller: did, publicKeyJwk: mlDsa65PublicJwk(pq65.publicKey) });
    keys[`${relationship}/hybrid65`] = { id: id65, signer: mlDsaSigner(MLDSA65_SUITE, pq65.secretKey, id65) };

    const pq87 = ml_dsa87.keygen(seed(`${name} ${short} ml-dsa-87 g${generation}`));
    const id87 = `${did}#${short}-pq87-${generation}`;
    verificationMethod.push({ id: id87, type: 'JsonWebKey', controller: did, publicKeyJwk: experimentalMlDsa87PublicJwk(pq87.publicKey) });
    keys[`${relationship}/hybrid87`] = { id: id87, signer: mlDsaSigner(MLDSA87_SUITE, pq87.secretKey, id87) };
  }
  const ids = (relationship: string) => (['classical', 'hybrid65', 'hybrid87'] as const).map((s) => keys[`${relationship}/${s}`].id);
  return {
    did,
    didDocument: {
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: did,
      verificationMethod,
      assertionMethod: ids('assertionMethod'),
      authentication: ids('authentication'),
    },
    signers: (relationship, securing) =>
      securing === 'classical'
        ? [keys[`${relationship}/classical`].signer]
        : [keys[`${relationship}/classical`].signer, keys[`${relationship}/${securing}`].signer],
  };
}

/** A copy of a DID document without the given verification methods, as after the controller removes them. */
export function withoutMethods(didDocument: Json, remove: (methodId: string) => boolean): Json {
  const doc = clone(didDocument);
  doc.verificationMethod = doc.verificationMethod.filter((m: Json) => !remove(m.id));
  doc.assertionMethod = doc.assertionMethod.filter((id: string) => !remove(id));
  doc.authentication = doc.authentication.filter((id: string) => !remove(id));
  return doc;
}

const statusEntry = (listUrl: string, index: number): Json => ({
  id: `${listUrl}#${index}`,
  type: 'BitstringStatusListEntry',
  statusPurpose: 'revocation',
  statusListIndex: String(index),
  statusListCredential: listUrl,
});

/** PR #52 Section 11.8, first example: purchasing delegation with a per-order limit. */
export const delegationCredential = (issuer: string, holder: string): Json => ({
  '@context': [VC_V2_CONTEXT, ANP_AUTHORIZATION_CONTEXT],
  id: 'urn:uuid:cdf2506e-b40d-4124-934b-7a9711fe5331',
  type: ['VerifiableCredential', DELEGATION_TYPE],
  issuer,
  validFrom: '2026-12-01T00:00:00Z',
  validUntil: '2026-12-31T00:00:00Z',
  credentialSubject: {
    id: holder,
    permissions: [{ resource: ORDERS_RESOURCE, actions: ['orders.create'], constraints: { perOperationLimit: { value: '5000.00', currency: 'CNY' } } }],
  },
  credentialStatus: statusEntry(STATUS_LIST_URL, 94567),
});

/** PR #52 Section 11.8, role example, recast for the purchasing Agent so one holder can present either. */
export const roleCredential = (issuer: string, holder: string): Json => ({
  '@context': [VC_V2_CONTEXT, ANP_AUTHORIZATION_CONTEXT],
  id: 'urn:uuid:0b6f2d7e-3c41-4a8e-9f05-6d2a7c1e8b34',
  type: ['VerifiableCredential', ROLE_TYPE],
  issuer,
  validFrom: '2026-12-01T00:00:00Z',
  validUntil: '2027-03-01T00:00:00Z',
  credentialSubject: {
    id: holder,
    role: 'Purchasing agent',
    capabilities: [
      { action: 'https://vocab.example/purchasing#requestQuote' },
      { action: PURCHASE_ORDER_ACTION, constraints: { perOperationLimit: { value: '5000.00', currency: 'CNY' } } },
      { action: 'https://vocab.example/purchasing#queryOrderStatus' },
    ],
  },
  credentialStatus: statusEntry(STATUS_LIST_URL, 94568),
});

/** STAND-IN. PR #52 lets a verifier ask for an organization identity credential but defines no format. */
export const orgIdentityCredential = (issuer: string, organization: string): Json => ({
  '@context': [VC_V2_CONTEXT, ANP_AUTHORIZATION_CONTEXT],
  id: 'urn:uuid:7a1c9e52-5b0f-4c7d-8e21-3f6a9d0b4c18',
  type: ['VerifiableCredential', ORG_IDENTITY_TYPE],
  issuer,
  validFrom: '2026-07-01T00:00:00Z',
  validUntil: '2027-07-01T00:00:00Z',
  credentialSubject: {
    id: organization,
    legalName: 'Example Trading Co., Ltd.',
    jurisdiction: 'CN',
    registrationNumber: '91310000MA1FL0EX4C',
    registeredAddress: 'No. 100 Example Road, Pudong New Area, Shanghai',
  },
  credentialStatus: statusEntry(REGISTRY_STATUS_LIST_URL, 20417),
});

/** STAND-IN for a second attached credential, used only to measure the three-credential case. */
export const supplierQualificationCredential = (issuer: string, organization: string): Json => ({
  '@context': [VC_V2_CONTEXT, ANP_AUTHORIZATION_CONTEXT],
  id: 'urn:uuid:e3d5a8b1-9c64-4f2e-b7a0-1d8c5e9f2a63',
  type: ['VerifiableCredential', SUPPLIER_QUALIFICATION_TYPE],
  issuer,
  validFrom: '2026-10-01T00:00:00Z',
  validUntil: '2027-10-01T00:00:00Z',
  credentialSubject: {
    id: organization,
    qualification: 'Approved buyer, tier 2',
    scheme: 'https://registry.example/schemes/approved-buyer/2026',
    assessedOn: '2026-09-28',
  },
  credentialStatus: statusEntry(REGISTRY_STATUS_LIST_URL, 20418),
});

export interface IssueOptions {
  created?: string;
  pqEncoding?: PqEncoding;
}

export function issueCredential(unsecured: Json, issuer: Party, securing: Securing, options: IssueOptions = {}): Promise<Json> {
  return secure(unsecured, issuer.signers('assertionMethod', securing), {
    proofPurpose: 'assertionMethod',
    created: options.created ?? unsecured.validFrom,
    pqEncoding: options.pqEncoding,
  });
}

/** A status list for `issuer`, valid around NOW, secured like the credentials it speaks for. */
export function issueStatusList(url: string, issuer: Party, securing: Securing, setIndexes: number[] = [], overrides: Json = {}): Promise<Json> {
  const list = {
    ...buildStatusListCredential({ id: url, issuer: issuer.did, validFrom: '2026-12-16T00:00:00Z', validUntil: '2026-12-17T00:00:00Z', setIndexes }),
    // buildStatusListCredential adds the ATP context term; PR #52 verifiers enforce a context allowlist.
    '@context': [VC_V2_CONTEXT],
    ...overrides,
  };
  return issueCredential(list, issuer, securing, { created: list.validFrom as string });
}

export interface PresentOptions {
  challenge: string;
  domain?: string;
  created?: string;
  pqEncoding?: PqEncoding;
}

/** The holder-bound presentation of PR #52 Section 11.3, as compact JSON text (what the size cap measures). */
export async function present(credentials: Json[], holder: Party, vpProof: Securing, options: PresentOptions): Promise<string> {
  const unsecured: Json = {
    '@context': [VC_V2_CONTEXT],
    type: ['VerifiablePresentation'],
    holder: holder.did,
    verifiableCredential: credentials,
  };
  const vp = await secure(unsecured, holder.signers('authentication', vpProof), {
    proofPurpose: 'authentication',
    created: options.created ?? '2026-12-16T11:59:30Z',
    domain: options.domain ?? VERIFIER_DOMAIN,
    challenge: options.challenge,
    pqEncoding: options.pqEncoding,
  });
  return JSON.stringify(vp);
}

export const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** Issuer, holder, registry, published status lists and a verifier's stores: one self-contained offline world. */
export interface World {
  corp: Party;
  agent: Party;
  registry: Party;
  didDocuments: Map<string, Json>;
  statusLists: Map<string, unknown>;
  trustedIssuers: Set<string>;
  transactions: TransactionStore;
  /** Open a presentation transaction (PR #52 Section 11.6) and return its challenge. */
  request(overrides?: Partial<PresentationTransaction>): string;
  context(policy: VerifierPolicy, now?: Date): VerifierContext;
}

export async function makeWorld(statusSecuring: Securing = 'hybrid65'): Promise<World> {
  const corp = await makeParty('corp.example', 'issuer');
  const agent = await makeParty('agents.example', 'agent-a');
  const registry = await makeParty('registry.example', 'issuer');
  const didDocuments = new Map<string, Json>([corp, agent, registry].map((p) => [p.did, p.didDocument]));
  const statusLists = new Map<string, unknown>([
    [STATUS_LIST_URL, await issueStatusList(STATUS_LIST_URL, corp, statusSecuring)],
    [REGISTRY_STATUS_LIST_URL, await issueStatusList(REGISTRY_STATUS_LIST_URL, registry, statusSecuring)],
  ]);
  const transactions = new TransactionStore();
  const trustedIssuers = new Set([corp.did, registry.did]);
  let counter = 0;
  return {
    corp, agent, registry, didDocuments, statusLists, trustedIssuers, transactions,
    request(overrides = {}) {
      counter += 1;
      // 128 bits, base64url. Derived, not random, so presentations are reproducible.
      const challenge = Buffer.from(seed(`challenge ${counter}`).slice(0, 16)).toString('base64url');
      transactions.add({
        challenge,
        requesterDid: agent.did,
        profile: PR52_PROFILE,
        domain: VERIFIER_DOMAIN,
        credentialTypes: [DELEGATION_TYPE],
        mode: 'operation',
        resource: ORDERS_RESOURCE,
        actions: ['orders.create'],
        expiresAt: new Date(NOW.getTime() + 300_000),
        amount: { value: '4200.00', currency: 'CNY' },
        ...overrides,
      });
      return challenge;
    },
    context: (policy, now = NOW) => ({
      policy,
      now,
      transactions,
      resolveDid: (did) => didDocuments.get(did),
      fetchStatusList: (url) => statusLists.get(url),
      isTrustedIssuer: (did) => trustedIssuers.has(did),
    }),
  };
}
