/**
 * EXPERIMENTAL. Test 8 of the Dec 16 handoff: signing and verification time, hybrid against
 * Ed25519 only.
 *
 * This reports; it does not gate. Wall-clock assertions fail on a busy CI runner for reasons
 * that have nothing to do with the change under test, so the only assertions are that every
 * measured operation actually produced a valid result. Read the numbers from the test output.
 *
 * The figures are for the pure-JavaScript @noble implementations under ts-jest, single thread.
 * They say how the legs compare on one machine, not how a production signer (KMS, native code)
 * performs. Independent runs are the reference.
 */
import { delegationCredential, issueCredential, makeWorld, present, type Securing, type World } from '../../test-support/pr52-hybrid/fixtures.js';
import { MLDSA87_SUITE, type Json } from '../../test-support/pr52-hybrid/proof-set.js';
import {
  verifyPresentation, ATP_HYBRID_VERIFIER, ATP_HYBRID_VP_VERIFIER, PR52_VERIFIER,
  type VerifierPolicy,
} from '../../test-support/pr52-hybrid/verifier.js';

jest.setTimeout(300_000);

const ROUNDS = 5;
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const start = process.hrtime.bigint();
  const value = await fn();
  return { ms: Number(process.hrtime.bigint() - start) / 1e6, value };
}

describe('PR #52 hybrid timing (EXPERIMENTAL, report only)', () => {
  let world: World;
  beforeAll(async () => {
    world = await makeWorld('hybrid87');
  });

  it('reports issue, present and verify time for classical, ML-DSA-65 and ML-DSA-87', async () => {
    const with87: VerifierPolicy = { ...ATP_HYBRID_VP_VERIFIER, supportedCryptosuites: [...ATP_HYBRID_VP_VERIFIER.supportedCryptosuites, MLDSA87_SUITE] };
    const cases: { name: string; securing: Securing; policy: VerifierPolicy }[] = [
      { name: 'Ed25519 only', securing: 'classical', policy: PR52_VERIFIER },
      { name: 'hybrid ML-DSA-65 creds, classical VP', securing: 'hybrid65', policy: { ...ATP_HYBRID_VERIFIER, supportedCryptosuites: with87.supportedCryptosuites } },
      { name: 'hybrid ML-DSA-65, VC and VP', securing: 'hybrid65', policy: with87 },
      { name: 'hybrid ML-DSA-87, VC and VP', securing: 'hybrid87', policy: with87 },
    ];
    const lines: string[] = [`Median of ${ROUNDS} rounds, milliseconds (issue VC / sign VP / verify presentation incl. status list)`];
    for (const c of cases) {
      const issue: number[] = [];
      const sign: number[] = [];
      const verify: number[] = [];
      const vpSecuring: Securing = c.policy.vpProof === 'hybrid' ? c.securing : 'classical';
      for (let round = 0; round < ROUNDS; round += 1) {
        const issued = await timed<Json>(() => issueCredential(delegationCredential(world.corp.did, world.agent.did), world.corp, c.securing));
        const challenge = world.request();
        const presented = await timed(() => present([issued.value], world.agent, vpSecuring, { challenge }));
        const verified = await timed(() => verifyPresentation(presented.value, world.agent.did, world.context(c.policy)));
        expect(verified.value).toMatchObject({ ok: true });
        issue.push(issued.ms);
        sign.push(presented.ms);
        verify.push(verified.ms);
      }
      for (const ms of [...issue, ...sign, ...verify]) expect(Number.isFinite(ms) && ms > 0).toBe(true);
      lines.push(`  ${c.name}: ${median(issue).toFixed(1)} / ${median(sign).toFixed(1)} / ${median(verify).toFixed(1)}`);
    }
    console.info(lines.join('\n'));
  });
});
