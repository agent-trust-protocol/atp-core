/**
 * EXPERIMENTAL. ATP Hybrid (Ed25519 + ML-DSA proof set, "interop mode") exercised against a
 * reference implementation of PR #52's verification order (w3c-cg/ai-agent-protocol pull 52,
 * Section 11.4). Offline: DID resolution, status lists and the trust policy are in-memory.
 *
 * Numbering follows the test plan in the Dec 16 handoff:
 *   2  both proofs valid                      -> accepted
 *   3  one leg tampered, either way           -> rejected
 *   4  one proof stripped, hybrid required    -> rejected (profile pinning)
 *   5  PR #52 verifier, interop-mode document -> accepted on the Ed25519 proof
 *   6  PR #52's rejections hold under hybrid
 *   7  holder key rotation keeps the VC; a removed issuer key rejects it
 *   9  vpProof: classical | hybrid
 * (1, size, and 8, timing, have their own files.)
 */
import {
  clone, delegationCredential, issueCredential, issueStatusList, makeParty, makeWorld, orgIdentityCredential, present, roleCredential,
  utf8Bytes, withoutMethods, NOW, ORG_IDENTITY_TYPE, PURCHASE_ORDER_ACTION, STATUS_LIST_URL,
  type Party, type Securing, type World,
} from '../../test-support/pr52-hybrid/fixtures.js';
import { EDDSA_SUITE, MLDSA65_SUITE, MLDSA87_SUITE, type Json } from '../../test-support/pr52-hybrid/proof-set.js';
import {
  verifyPresentation, ATP_HYBRID_VERIFIER, ATP_HYBRID_VP_VERIFIER, PR52_MIN_SUPPORTED_BYTES, PR52_STRICT_VERIFIER, PR52_VERIFIER, ROLE_TYPE,
  type PresentationTransaction, type Pr52Result, type VerifierPolicy,
} from '../../test-support/pr52-hybrid/verifier.js';

jest.setTimeout(120_000);

/** Change one character of a proofValue, keeping its alphabet and length. */
function tamperValue(value: string, at = 40): string {
  const replacement = value[at] === 'B' ? 'C' : 'B';
  return value.slice(0, at) + replacement + value.slice(at + 1);
}
const pqProof = (doc: Json): Json => doc.proof.find((p: Json) => p.cryptosuite !== EDDSA_SUITE);
const edProof = (doc: Json): Json => doc.proof.find((p: Json) => p.cryptosuite === EDDSA_SUITE);
const code = (result: Pr52Result): string => (result.ok ? 'ACCEPT' : result.code);

describe('ATP Hybrid over PR #52 (EXPERIMENTAL)', () => {
  let world: World;
  let hybridVc: Json;
  let classicalVc: Json;
  let hybridRoleVc: Json;
  let hybridOrgVc: Json;
  let originalDidDocuments: Map<string, Json>;
  let originalStatusLists: Map<string, unknown>;

  beforeAll(async () => {
    world = await makeWorld('hybrid65');
    const { corp, agent, registry } = world;
    hybridVc = await issueCredential(delegationCredential(corp.did, agent.did), corp, 'hybrid65');
    classicalVc = await issueCredential(delegationCredential(corp.did, agent.did), corp, 'classical');
    hybridRoleVc = await issueCredential(roleCredential(corp.did, agent.did), corp, 'hybrid65');
    hybridOrgVc = await issueCredential(orgIdentityCredential(registry.did, corp.did), registry, 'hybrid65');
    originalDidDocuments = new Map(world.didDocuments);
    originalStatusLists = new Map(world.statusLists);
  });

  afterEach(() => {
    // Tests model rotation, removal and revocation by replacing what resolves. Put it back.
    for (const [did, doc] of originalDidDocuments) world.didDocuments.set(did, doc);
    for (const [url, list] of originalStatusLists) world.statusLists.set(url, list);
  });

  /** What the holder sends for a verifier with this policy. */
  const vpSecuringFor = (policy: VerifierPolicy): Securing => (policy.vpProof === 'hybrid' ? 'hybrid65' : 'classical');

  async function submit(
    policy: VerifierPolicy,
    credentials: Json[],
    options: { vpProof?: Securing; holder?: Party; transaction?: Partial<PresentationTransaction>; mutate?: (vp: Json) => void; mutateCredential?: (vc: Json) => void; now?: Date; created?: string } = {}
  ): Promise<{ result: Pr52Result; vpText: string; challenge: string }> {
    const challenge = world.request(options.transaction);
    if (options.mutateCredential) {
      // Altered BEFORE the holder signs, so the presentation proof is genuine and only the credential is at fault.
      const altered = clone(credentials[0]);
      options.mutateCredential(altered);
      credentials = [altered, ...credentials.slice(1)];
    }
    let vpText = await present(credentials, options.holder ?? world.agent, options.vpProof ?? vpSecuringFor(policy), { challenge, created: options.created });
    if (options.mutate) {
      const vp = JSON.parse(vpText);
      options.mutate(vp);
      vpText = JSON.stringify(vp);
    }
    return { result: await verifyPresentation(vpText, world.agent.did, world.context(policy, options.now)), vpText, challenge };
  }

  // ───────────────────────── 2: both proofs valid ─────────────────────────

  describe('2. hybrid VC and VP with both proofs valid', () => {
    it('accepts a hybrid credential in a hybrid presentation, and records that both legs were verified', async () => {
      const { result } = await submit(ATP_HYBRID_VP_VERIFIER, [hybridVc]);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      expect(result.record.verifiedSuites).toEqual({ presentation: [EDDSA_SUITE, MLDSA65_SUITE], credentials: [[EDDSA_SUITE, MLDSA65_SUITE]] });
      expect(result.record).toMatchObject({ issuer: world.corp.did, holder: world.agent.did, credentialId: hybridVc.id });
      expect(result.record.accepted.constraints.perOperationLimit).toEqual({ value: '5000.00', currency: 'CNY' });
    });

    it('accepts the default profile: hybrid credential, classical presentation proof', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc]);
      expect(code(result)).toBe('ACCEPT');
      if (result.ok) expect(result.record.verifiedSuites.presentation).toEqual([EDDSA_SUITE]);
    });

    it('accepts the normal two-credential case (role credential plus organization identity) inside 16 KiB', async () => {
      const { result, vpText } = await submit(ATP_HYBRID_VERIFIER, [hybridRoleVc, hybridOrgVc], {
        transaction: { credentialTypes: [ROLE_TYPE], businessActions: [PURCHASE_ORDER_ACTION], attachedCredentialTypes: [ORG_IDENTITY_TYPE] },
      });
      expect(code(result)).toBe('ACCEPT');
      expect(utf8Bytes(vpText)).toBeLessThanOrEqual(PR52_MIN_SUPPORTED_BYTES);
      if (result.ok) expect(result.record.verifiedSuites.credentials).toEqual([[EDDSA_SUITE, MLDSA65_SUITE], [EDDSA_SUITE, MLDSA65_SUITE]]);
    });
  });

  // ───────────────────────── 3: one leg tampered ─────────────────────────

  describe('3. one valid leg never carries a tampered one', () => {
    it('valid Ed25519 + tampered ML-DSA on the credential is rejected', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], {
        mutateCredential: (vc) => { const p = pqProof(vc); p.proofValue = tamperValue(p.proofValue); },
      });
      expect(result).toMatchObject({ ok: false, step: 4, code: 'VC_MLDSA_PROOF_INVALID' });
    });

    it('valid ML-DSA + tampered Ed25519 on the credential is rejected', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], {
        mutateCredential: (vc) => { const p = edProof(vc); p.proofValue = tamperValue(p.proofValue); },
      });
      expect(result).toMatchObject({ ok: false, step: 4, code: 'VC_ED25519_PROOF_INVALID' });
    });

    it('a changed claim breaks both legs', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], {
        mutateCredential: (vc) => { vc.credentialSubject.permissions[0].constraints.perOperationLimit.value = '50000.00'; },
      });
      expect(code(result)).toBe('VC_BOTH_PROOFS_INVALID');
    });

    it('an ML-DSA proof lifted from another credential of the same issuer does not verify', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], {
        mutateCredential: (vc) => { pqProof(vc).proofValue = pqProof(hybridRoleVc).proofValue; },
      });
      expect(code(result)).toBe('VC_MLDSA_PROOF_INVALID');
    });

    it('a document cannot rename its parameter set: the cryptosuite must match the key', async () => {
      const accepts87: VerifierPolicy = { ...ATP_HYBRID_VERIFIER, supportedCryptosuites: [EDDSA_SUITE, MLDSA65_SUITE, MLDSA87_SUITE] };
      const { result } = await submit(accepts87, [hybridVc], {
        mutateCredential: (vc) => { pqProof(vc).cryptosuite = MLDSA87_SUITE; },
      });
      expect(code(result)).toBe('VC_KEY_SUITE_MISMATCH');
    });

    it.each([
      ['ML-DSA', pqProof, 'VP_MLDSA_PROOF_INVALID'],
      ['Ed25519', edProof, 'VP_ED25519_PROOF_INVALID'],
    ] as const)('a tampered %s leg on the presentation is rejected, and does not use up the challenge', async (_leg, pick, expected) => {
      const challenge = world.request();
      const genuine = await present([hybridVc], world.agent, 'hybrid65', { challenge });
      const tampered = JSON.parse(genuine);
      pick(tampered).proofValue = tamperValue(pick(tampered).proofValue);
      const ctx = world.context(ATP_HYBRID_VP_VERIFIER);
      expect(await verifyPresentation(JSON.stringify(tampered), world.agent.did, ctx)).toMatchObject({ ok: false, step: 2, code: expected });
      // Step 3 had not run, so the legitimate holder can still answer the same challenge.
      expect(code(await verifyPresentation(genuine, world.agent.did, ctx))).toBe('ACCEPT');
    });

    it('a supported proof is verified whenever it is present, even where the policy does not require it', async () => {
      // vpProof is classical here, yet a broken ML-DSA presentation proof still rejects.
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], {
        vpProof: 'hybrid65',
        mutate: (vp) => { pqProof(vp).proofValue = tamperValue(pqProof(vp).proofValue); },
      });
      expect(code(result)).toBe('VP_MLDSA_PROOF_INVALID');
    });
  });

  // ───────────────────────── 4: strip and downgrade ─────────────────────────

  describe('4. a stripped proof set is rejected by a hybrid-required verifier (profile pinning)', () => {
    const stripPq = (vc: Json) => { vc.proof = edProof(vc); };

    it('ML-DSA proof removed, presented as classical-only', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], { mutateCredential: stripPq });
      expect(result).toMatchObject({ ok: false, step: 4, code: 'VC_PQ_PROOF_REQUIRED' });
    });

    it('the same stripped credential is still a valid PR #52 credential, which is why only the verifier can stop the downgrade', async () => {
      const { result } = await submit(PR52_VERIFIER, [hybridVc], { mutateCredential: stripPq });
      expect(code(result)).toBe('ACCEPT');
    });

    it('a credential that was only ever issued classically is rejected the same way', async () => {
      expect(code((await submit(ATP_HYBRID_VERIFIER, [classicalVc])).result)).toBe('VC_PQ_PROOF_REQUIRED');
    });

    it('Ed25519 proof removed, ML-DSA alone, is rejected: hybrid means both', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], {
        mutateCredential: (vc) => { vc.proof = [pqProof(vc)]; },
      });
      expect(code(result)).toBe('VC_ED25519_PROOF_MISSING');
    });

    it('relabelling the ML-DSA proof as an unknown suite does not turn it into something to ignore', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], {
        mutateCredential: (vc) => { pqProof(vc).cryptosuite = 'future-suite-2030'; },
      });
      expect(code(result)).toBe('VC_UNSUPPORTED_CRYPTOSUITE');
    });

    it('a second proof of the same kind is rejected: the document gets no say in which one counts', async () => {
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc], {
        mutateCredential: (vc) => { vc.proof.push(clone(edProof(vc))); },
      });
      expect(code(result)).toBe('VC_DUPLICATE_PROOF');
    });

    it('a classical-only status list under a hybrid credential is rejected: the list is held to the same requirement', async () => {
      world.statusLists.set(STATUS_LIST_URL, await issueStatusList(STATUS_LIST_URL, world.corp, 'classical'));
      const { result } = await submit(ATP_HYBRID_VERIFIER, [hybridVc]);
      expect(result).toMatchObject({ ok: false, step: 6, code: 'STATUS_PQ_PROOF_REQUIRED' });
    });
  });

  // ───────────────────────── 5: PR #52 interop ─────────────────────────

  describe('5. a PR #52 verifier (eddsa-jcs-2022 only) and an interop-mode credential', () => {
    it('accepts it, using only the Ed25519 proof', async () => {
      const { result } = await submit(PR52_VERIFIER, [hybridVc]);
      expect(code(result)).toBe('ACCEPT');
      if (result.ok) expect(result.record.verifiedSuites).toEqual({ presentation: [EDDSA_SUITE], credentials: [[EDDSA_SUITE]] });
    });

    it('accepts a hybrid presentation proof the same way', async () => {
      expect(code((await submit(PR52_VERIFIER, [hybridVc], { vpProof: 'hybrid65' })).result)).toBe('ACCEPT');
    });

    it('gets classical security only: it cannot see a broken ML-DSA leg', async () => {
      const { result } = await submit(PR52_VERIFIER, [hybridVc], {
        mutateCredential: (vc) => { const p = pqProof(vc); p.proofValue = tamperValue(p.proofValue); },
      });
      expect(code(result)).toBe('ACCEPT');
    });

    it('still accepts a plain PR #52 credential with a single proof object', async () => {
      expect(code((await submit(PR52_VERIFIER, [classicalVc])).result)).toBe('ACCEPT');
    });

    // FINDING for the PR #52 review. Section 11.4 step 1 says "Reject ... unsupported cryptosuites"
    // and the field tables say "proof ... a DataIntegrityProof" (singular). A verifier that reads
    // either literally rejects an interop-mode credential. Interop mode only works if PR #52 says
    // that a proof set is allowed and that a proof with an unknown suite is skipped, not fatal.
    it('FINDING: a verifier that reads PR #52 literally rejects the proof set', async () => {
      expect(code((await submit(PR52_STRICT_VERIFIER, [hybridVc])).result)).toBe('VC_PROOF_SET_NOT_ACCEPTED');
      const rejectsUnknownSuites: VerifierPolicy = { ...PR52_STRICT_VERIFIER, acceptProofSets: true };
      expect(code((await submit(rejectsUnknownSuites, [hybridVc])).result)).toBe('VC_UNSUPPORTED_CRYPTOSUITE');
    });
  });

  // ───────────────────────── 6: PR #52 rejections under hybrid ─────────────────────────

  describe.each([
    ['vpProof: classical', ATP_HYBRID_VERIFIER],
    ['vpProof: hybrid', ATP_HYBRID_VP_VERIFIER],
  ] as const)("6. PR #52's rejections hold under hybrid (%s)", (_name, policy) => {
    it('replay: a presentation is accepted once', async () => {
      const { result, vpText } = await submit(policy, [hybridVc]);
      expect(code(result)).toBe('ACCEPT');
      expect(await verifyPresentation(vpText, world.agent.did, world.context(policy))).toMatchObject({ ok: false, code: 'CHALLENGE_REPLAYED' });
    });

    it('expired challenge', async () => {
      // Signed in time, delivered 301 s after the request was issued.
      const { result } = await submit(policy, [hybridVc], { now: new Date(NOW.getTime() + 301_000) });
      expect(result).toMatchObject({ ok: false, step: 2, code: 'CHALLENGE_EXPIRED' });
    });

    it('stale presentation: created outside 300 s plus skew', async () => {
      const { result } = await submit(policy, [hybridVc], { created: '2026-12-16T11:50:00Z' });
      expect(code(result)).toBe('VP_CREATED_OUT_OF_WINDOW');
    });

    it('issuer = holder: an Agent cannot delegate to itself, even with valid hybrid proofs and a trusted DID', async () => {
      const { agent } = world;
      world.trustedIssuers.add(agent.did);
      try {
        const selfIssued = await issueCredential(delegationCredential(agent.did, agent.did), agent, 'hybrid65');
        expect((await submit(policy, [selfIssued])).result).toMatchObject({ ok: false, step: 4, code: 'ISSUER_IS_HOLDER' });
      } finally {
        world.trustedIssuers.delete(agent.did);
      }
    });

    it('revoked status', async () => {
      world.statusLists.set(STATUS_LIST_URL, await issueStatusList(STATUS_LIST_URL, world.corp, 'hybrid65', [94567]));
      expect((await submit(policy, [hybridVc])).result).toMatchObject({ ok: false, step: 6, code: 'REVOKED' });
    });

    it('failed status fetch is a rejection, never "assume valid"', async () => {
      world.statusLists.delete(STATUS_LIST_URL);
      expect(code((await submit(policy, [hybridVc])).result)).toBe('STATUS_UNAVAILABLE');
      const throwing = { ...world.context(policy), fetchStatusList: () => { throw new Error('ECONNREFUSED'); } };
      const challenge = world.request();
      const vpText = await present([hybridVc], world.agent, vpSecuringFor(policy), { challenge });
      expect(await verifyPresentation(vpText, world.agent.did, throwing)).toMatchObject({ ok: false, step: 6, code: 'STATUS_UNAVAILABLE' });
    });
  });

  describe("6b. the rest of PR #52's pipeline is unchanged by the extra proof", () => {
    it('an expired status list rejects', async () => {
      world.statusLists.set(STATUS_LIST_URL, await issueStatusList(STATUS_LIST_URL, world.corp, 'hybrid65', [], { validFrom: '2026-12-14T00:00:00Z', validUntil: '2026-12-15T00:00:00Z' }));
      expect(code((await submit(ATP_HYBRID_VERIFIER, [hybridVc])).result)).toBe('STATUS_LIST_EXPIRED');
    });

    it('a presentation signed for another verifier rejects', async () => {
      const challenge = world.request();
      const vpText = await present([hybridVc], world.agent, 'classical', { challenge, domain: 'https://other.example' });
      expect(code(await verifyPresentation(vpText, world.agent.did, world.context(ATP_HYBRID_VERIFIER)))).toBe('DOMAIN_MISMATCH');
    });

    it('a presentation relayed by another requester rejects and leaves the challenge usable', async () => {
      const challenge = world.request();
      const vpText = await present([hybridVc], world.agent, 'classical', { challenge });
      const ctx = world.context(ATP_HYBRID_VERIFIER);
      expect(await verifyPresentation(vpText, world.registry.did, ctx)).toMatchObject({ ok: false, step: 3, code: 'HOLDER_BINDING_MISMATCH' });
      expect(code(await verifyPresentation(vpText, world.agent.did, ctx))).toBe('ACCEPT');
    });

    it('an issuer outside the local trust policy rejects, however good its signatures', async () => {
      world.trustedIssuers.delete(world.corp.did);
      try {
        expect((await submit(ATP_HYBRID_VERIFIER, [hybridVc])).result).toMatchObject({ ok: false, step: 7, code: 'ISSUER_NOT_TRUSTED' });
      } finally {
        world.trustedIssuers.add(world.corp.did);
      }
    });

    it('perOperationLimit: over the limit, another currency, or no documented amount all reject', async () => {
      expect(code((await submit(ATP_HYBRID_VERIFIER, [hybridVc], { transaction: { amount: { value: '5000.01', currency: 'CNY' } } })).result)).toBe('LIMIT_EXCEEDED');
      expect(code((await submit(ATP_HYBRID_VERIFIER, [hybridVc], { transaction: { amount: { value: '10.00', currency: 'USD' } } })).result)).toBe('CONSTRAINT_NOT_ENFORCEABLE');
      expect(code((await submit(ATP_HYBRID_VERIFIER, [hybridVc], { transaction: { amount: undefined } })).result)).toBe('CONSTRAINT_NOT_ENFORCEABLE');
      expect(code((await submit(ATP_HYBRID_VERIFIER, [hybridVc], { transaction: { amount: { value: '5000', currency: 'CNY' } } })).result)).toBe('ACCEPT');
    });

    it('a presentation over the configured maximum is rejected before anything is parsed', async () => {
      const tiny: VerifierPolicy = { ...ATP_HYBRID_VERIFIER, maxPresentationBytes: 4096 };
      expect((await submit(tiny, [hybridVc])).result).toMatchObject({ ok: false, step: 1, code: 'PRESENTATION_TOO_LARGE' });
    });

    it('duplicate JSON member names reject', async () => {
      const challenge = world.request();
      const vpText = await present([hybridVc], world.agent, 'classical', { challenge });
      const doubled = vpText.replace('"holder":', `"holder":"${world.registry.did}","holder":`);
      expect(code(await verifyPresentation(doubled, world.agent.did, world.context(ATP_HYBRID_VERIFIER)))).toBe('MALFORMED_JSON');
    });
  });

  // ───────────────────────── 7: key lifecycle ─────────────────────────

  describe('7. key rotation and removal', () => {
    it('holder key rotation keeps the credential valid: it binds the DID, not a key', async () => {
      const rotated = await makeParty('agents.example', 'agent-a', 2);
      expect(rotated.did).toBe(world.agent.did);
      world.didDocuments.set(rotated.did, rotated.didDocument);
      for (const policy of [ATP_HYBRID_VERIFIER, ATP_HYBRID_VP_VERIFIER]) {
        expect(code((await submit(policy, [hybridVc], { holder: rotated })).result)).toBe('ACCEPT');
      }
    });

    it('after rotation the old holder keys no longer sign a presentation', async () => {
      const rotated = await makeParty('agents.example', 'agent-a', 2);
      world.didDocuments.set(rotated.did, rotated.didDocument);
      expect(code((await submit(ATP_HYBRID_VERIFIER, [hybridVc])).result)).toBe('VP_ED25519_KEY_NOT_AUTHORIZED');
      expect(code((await submit(ATP_HYBRID_VP_VERIFIER, [hybridVc])).result)).toBe('VP_ED25519_KEY_NOT_AUTHORIZED');
    });

    it('a removed issuer Ed25519 key rejects the credential', async () => {
      world.didDocuments.set(world.corp.did, withoutMethods(world.corp.didDocument, (id) => id.endsWith('#assert-1')));
      expect((await submit(ATP_HYBRID_VERIFIER, [hybridVc])).result).toMatchObject({ ok: false, step: 4, code: 'VC_ED25519_KEY_NOT_AUTHORIZED' });
    });

    it('a removed issuer ML-DSA key rejects it too, although the Ed25519 leg alone would still verify', async () => {
      world.didDocuments.set(world.corp.did, withoutMethods(world.corp.didDocument, (id) => id.endsWith('#assert-pq65-1')));
      expect(code((await submit(ATP_HYBRID_VERIFIER, [hybridVc])).result)).toBe('VC_MLDSA_KEY_NOT_AUTHORIZED');
      // The same state is invisible to a classical verifier: key removal has to cover both keys.
      expect(code((await submit(PR52_VERIFIER, [hybridVc])).result)).toBe('ACCEPT');
    });

    it('an issuer key moved out of assertionMethod (still listed, only under authentication) is not an issuing key', async () => {
      const doc = clone(world.corp.didDocument);
      doc.assertionMethod = doc.assertionMethod.filter((id: string) => !id.endsWith('#assert-pq65-1'));
      doc.authentication.push(`${world.corp.did}#assert-pq65-1`);
      world.didDocuments.set(world.corp.did, doc);
      expect(code((await submit(ATP_HYBRID_VERIFIER, [hybridVc])).result)).toBe('VC_MLDSA_KEY_NOT_AUTHORIZED');
    });
  });

  // ───────────────────────── 9: the vpProof switch ─────────────────────────

  describe('9. vpProof: classical | hybrid', () => {
    it('defaults to classical, with hybrid credentials', () => {
      expect(ATP_HYBRID_VERIFIER).toMatchObject({ vpProof: 'classical', credentialProof: 'hybrid' });
    });

    it.each([
      ['classical', 'classical', 'ACCEPT'],
      ['classical', 'hybrid65', 'ACCEPT'],
      ['hybrid', 'classical', 'VP_PQ_PROOF_REQUIRED'],
      ['hybrid', 'hybrid65', 'ACCEPT'],
    ] as const)('verifier vpProof=%s, holder signs %s -> %s', async (setting, holderSigns, expected) => {
      const policy = setting === 'hybrid' ? ATP_HYBRID_VP_VERIFIER : ATP_HYBRID_VERIFIER;
      const { result, challenge } = await submit(policy, [hybridVc], { vpProof: holderSigns });
      expect(code(result)).toBe(expected);
      // A refused downgrade happens at step 2 and must not consume the challenge.
      if (!result.ok) expect(world.transactions.get(challenge)).toBeDefined();
    });

    it('the switch never relaxes the credential requirement', async () => {
      for (const policy of [ATP_HYBRID_VERIFIER, ATP_HYBRID_VP_VERIFIER]) {
        expect(code((await submit(policy, [classicalVc])).result)).toBe('VC_PQ_PROOF_REQUIRED');
      }
    });

    it('hybrid needs the larger size profile for two credentials: over at 16 KiB, accepted at 32 KiB', async () => {
      const transaction = { credentialTypes: [ROLE_TYPE], businessActions: [PURCHASE_ORDER_ACTION], attachedCredentialTypes: [ORG_IDENTITY_TYPE] };
      const at16: VerifierPolicy = { ...ATP_HYBRID_VP_VERIFIER, maxPresentationBytes: PR52_MIN_SUPPORTED_BYTES };
      expect(code((await submit(at16, [hybridRoleVc, hybridOrgVc], { transaction })).result)).toBe('PRESENTATION_TOO_LARGE');
      expect(code((await submit(ATP_HYBRID_VP_VERIFIER, [hybridRoleVc, hybridOrgVc], { transaction })).result)).toBe('ACCEPT');
    });
  });
});
