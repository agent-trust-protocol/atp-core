/**
 * EXPERIMENTAL. Size regression for ATP Hybrid presentations against PR #52's size rule
 * (w3c-cg/ai-agent-protocol pull 52, Section 11.4 step 1: "implementations MUST support at
 * least 16 KiB and enforce a finite configured maximum").
 *
 * 16 KiB is therefore the size every conforming verifier is guaranteed to take, not a ceiling
 * on what a verifier may take. A presentation above it is not invalid; it is just not portable.
 *
 * Fixtures are deterministic (see test-support/pr52-hybrid/fixtures.ts), so the byte counts
 * below are exact. A change to any of them is a change to the wire format or the fixtures and
 * has to be made on purpose. Size = UTF-8 bytes of the compact JSON presentation.
 */
import {
  issueCredential, makeWorld, orgIdentityCredential, present, roleCredential, supplierQualificationCredential, utf8Bytes,
  type Securing, type World,
} from '../../test-support/pr52-hybrid/fixtures.js';
import { proofsOf, type Json, type PqEncoding } from '../../test-support/pr52-hybrid/proof-set.js';
import { PQ_PROFILE_MAX_BYTES, PR52_MIN_SUPPORTED_BYTES } from '../../test-support/pr52-hybrid/verifier.js';

interface Variant {
  name: string;
  credentials: Securing;
  vpProof: Securing;
  pqEncoding?: PqEncoding;
  /** Exact bytes with 1, 2 and 3 credentials. */
  bytes: [number, number, number];
}

const VARIANTS: Variant[] = [
  { name: 'Ed25519 only (PR #52 today)', credentials: 'classical', vpProof: 'classical', bytes: [2161, 3539, 4876] },
  { name: 'ML-DSA-65 credentials, classical VP proof', credentials: 'hybrid65', vpProof: 'classical', bytes: [6948, 13117, 19246] },
  { name: 'ML-DSA-87 credentials, classical VP proof', credentials: 'hybrid87', vpProof: 'classical', bytes: [8706, 16633, 24520] },
  { name: 'ML-DSA-65 full hybrid', credentials: 'hybrid65', vpProof: 'hybrid65', bytes: [11745, 17914, 24043] },
  { name: 'ML-DSA-87 full hybrid', credentials: 'hybrid87', vpProof: 'hybrid87', bytes: [15261, 23188, 31075] },
  { name: 'ML-DSA-65 full hybrid, base58btc', credentials: 'hybrid65', vpProof: 'hybrid65', pqEncoding: 'base58btc', bytes: [11958, 18235, 24471] },
];

describe('PR #52 hybrid presentation size (EXPERIMENTAL)', () => {
  let world: World;
  const measured = new Map<string, number[]>();

  // Pure-JavaScript ML-DSA is slow; each credential is issued once per securing and reused.
  const issued = new Map<string, Promise<Json[]>>();
  function credentialsFor(variant: Variant): Promise<Json[]> {
    const key = `${variant.credentials}/${variant.pqEncoding ?? 'base64url'}`;
    if (!issued.has(key)) {
      const options = { pqEncoding: variant.pqEncoding };
      issued.set(key, (async () => [
        await issueCredential(roleCredential(world.corp.did, world.agent.did), world.corp, variant.credentials, options),
        await issueCredential(orgIdentityCredential(world.registry.did, world.corp.did), world.registry, variant.credentials, options),
        await issueCredential(supplierQualificationCredential(world.registry.did, world.corp.did), world.registry, variant.credentials, options),
      ])());
    }
    return issued.get(key)!;
  }
  async function buildPresentation(variant: Variant, count: number): Promise<string> {
    const all = await credentialsFor(variant);
    return present(all.slice(0, count), world.agent, variant.vpProof, { challenge: 'JP-0hfyItrCTHObnXV3Svg', pqEncoding: variant.pqEncoding });
  }

  beforeAll(async () => {
    world = await makeWorld('classical');
    for (const variant of VARIANTS) {
      const sizes: number[] = [];
      for (const count of [1, 2, 3]) sizes.push(utf8Bytes(await buildPresentation(variant, count)));
      measured.set(variant.name, sizes);
    }
    // The table independent runs are compared against.
    const verdict = (n: number) => `${n} B ${n <= PR52_MIN_SUPPORTED_BYTES ? 'fits' : 'OVER'}`;
    console.info(
      ['Presentation size against 16,384 B (1 / 2 / 3 credentials)', ...VARIANTS.map((v) => `  ${v.name}: ${measured.get(v.name)!.map(verdict).join(' / ')}`)].join('\n')
    );
  }, 300_000);

  it.each(VARIANTS.map((v) => [v.name, v] as const))('%s: byte counts are pinned', (_name, variant) => {
    expect(measured.get(variant.name)).toEqual(variant.bytes);
  });

  it('unsecured credential bodies are small; the proofs are what cost', () => {
    const bodies = [
      roleCredential(world.corp.did, world.agent.did),
      orgIdentityCredential(world.registry.did, world.corp.did),
      supplierQualificationCredential(world.registry.did, world.corp.did),
    ].map((c) => utf8Bytes(JSON.stringify(c)));
    for (const size of bodies) {
      expect(size).toBeGreaterThan(500);
      expect(size).toBeLessThan(1100);
    }
  });

  it('the fixtures are what they claim: one proof when classical, a two-proof set when hybrid', async () => {
    const classical = JSON.parse(await buildPresentation(VARIANTS[0], 2));
    expect(Array.isArray(classical.proof)).toBe(false);
    expect(classical.verifiableCredential.map((c: Json) => proofsOf(c).length)).toEqual([1, 1]);
    const hybrid = JSON.parse(await buildPresentation(VARIANTS[3], 2));
    expect(proofsOf(hybrid).map((p: any) => p.cryptosuite)).toEqual(['eddsa-jcs-2022', 'mldsa65-jcs-2024']);
    expect(hybrid.verifiableCredential.map((c: Json) => proofsOf(c).length)).toEqual([2, 2]);
  });

  // ── The regression gates. These are the verdicts the design depends on. ──

  it('GATE: the default profile (ML-DSA-65 credentials, classical VP proof) fits 16 KiB with one and with two credentials', () => {
    const [one, two] = measured.get('ML-DSA-65 credentials, classical VP proof')!;
    expect(one).toBeLessThanOrEqual(PR52_MIN_SUPPORTED_BYTES);
    expect(two).toBeLessThanOrEqual(PR52_MIN_SUPPORTED_BYTES);
  });

  it('full hybrid breaks 16 KiB at two credentials, at ML-DSA-65 already', () => {
    expect(measured.get('ML-DSA-65 full hybrid')![0]).toBeLessThanOrEqual(PR52_MIN_SUPPORTED_BYTES);
    expect(measured.get('ML-DSA-65 full hybrid')![1]).toBeGreaterThan(PR52_MIN_SUPPORTED_BYTES);
    expect(measured.get('ML-DSA-87 full hybrid')![1]).toBeGreaterThan(PR52_MIN_SUPPORTED_BYTES);
  });

  it('ML-DSA-87 credentials with two credentials sit on the limit: within 1 KiB either way, so never rely on it', () => {
    // 16,633 B here. The handoff's first measurement was 15,860 B (fits). The difference is the
    // `@context` member that eddsa-jcs-2022 copies into every proof, plus fixture detail.
    // A verdict that flips on that is not a verdict.
    const two = measured.get('ML-DSA-87 credentials, classical VP proof')![1];
    expect(Math.abs(two - PR52_MIN_SUPPORTED_BYTES)).toBeLessThan(1024);
  });

  it('three credentials exceed 16 KiB in every hybrid variant', () => {
    for (const variant of VARIANTS.filter((v) => v.credentials !== 'classical')) {
      expect(measured.get(variant.name)![2]).toBeGreaterThan(PR52_MIN_SUPPORTED_BYTES);
    }
  });

  it('PR #52 as written stays far below the limit', () => {
    for (const size of measured.get('Ed25519 only (PR #52 today)')!) expect(size).toBeLessThan(PR52_MIN_SUPPORTED_BYTES / 2);
  });

  it('a 32 KiB post-quantum size profile covers every measured case', () => {
    for (const sizes of measured.values()) for (const size of sizes) expect(size).toBeLessThanOrEqual(PQ_PROFILE_MAX_BYTES);
  });

  it('the ML-DSA proofValue encoding changes no verdict (base58btc costs about 2 percent)', () => {
    const base64url = measured.get('ML-DSA-65 full hybrid')!;
    const base58btc = measured.get('ML-DSA-65 full hybrid, base58btc')!;
    base64url.forEach((size, i) => {
      expect(base58btc[i]).toBeGreaterThan(size);
      expect(base58btc[i] / size).toBeLessThan(1.03);
      expect(base58btc[i] <= PR52_MIN_SUPPORTED_BYTES).toBe(size <= PR52_MIN_SUPPORTED_BYTES);
    });
  });
});
