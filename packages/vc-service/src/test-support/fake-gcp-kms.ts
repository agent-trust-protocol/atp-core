/** An in-memory stand-in for Cloud KMS, the IAM Credentials API and the metadata server. Synthetic keys only. */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { crc32c } from '../services/gcp-kms-signer.js';

export const ED_VERSION = 'projects/atp-ed-test/locations/us-central1/keyRings/sign-ed25519/cryptoKeys/issuer/cryptoKeyVersions/1';
export const PQ_VERSION = 'projects/atp-pq-test/locations/us-central1/keyRings/sign-mldsa/cryptoKeys/issuer/cryptoKeyVersions/1';
export const ED_SA = 'ed25519-signer@atp-ed-test.iam.gserviceaccount.com';
export const PQ_SA = 'mldsa-signer@atp-pq-test.iam.gserviceaccount.com';

export interface FakeKms {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  calls: { url: string; token: string }[];
  /** Mutate a JSON response before it is returned, keyed by a substring of the URL. */
  tamper: Record<string, (body: any) => any>;
  mlDsaContext?: Uint8Array;
  edPublicKey: Uint8Array;
  pqPublicKey: Uint8Array;
}

export async function createFakeKms(): Promise<FakeKms> {
  const edSecret = new Uint8Array(32).fill(0x31);
  const edPublicKey = await ed25519.getPublicKeyAsync(edSecret);
  const pq = ml_dsa65.keygen(new Uint8Array(32).fill(0x32));
  const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(edPublicKey)]).toString('base64')}\n-----END PUBLIC KEY-----\n`;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fake: FakeKms = { calls: [], tamper: {}, edPublicKey, pqPublicKey: pq.publicKey, fetch: async () => json({}, 500) };

  fake.fetch = async (url, init) => {
    const token = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '').replace('Bearer ', '');
    fake.calls.push({ url, token });
    const reply = (body: any) => {
      const key = Object.keys(fake.tamper).find((k) => url.includes(k));
      return json(key ? fake.tamper[key](body) : body);
    };
    if (url.includes('metadata.google.internal')) return reply({ access_token: 'runtime-token', expires_in: 3600 });
    const impersonate = /serviceAccounts\/([^:]+):generateAccessToken$/.exec(url);
    if (impersonate) {
      if (token !== 'runtime-token') return json({}, 401);
      return reply({ accessToken: `token-for-${decodeURIComponent(impersonate[1])}`, expireTime: new Date(Date.now() + 3600_000).toISOString() });
    }
    const isEd = url.includes(ED_VERSION);
    const isPq = url.includes(PQ_VERSION);
    // Each key version only answers to its own service account, as the IAM bindings would enforce.
    if ((isEd && token !== `token-for-${ED_SA}`) || (isPq && token !== `token-for-${PQ_SA}`) || (!isEd && !isPq)) return json({}, 403);
    const name = isEd ? ED_VERSION : PQ_VERSION;
    if (url.endsWith('/publicKey')) {
      if (!isEd) return json({ error: 'publicKeyFormat is required for PQC algorithms' }, 400);
      return reply({ name, algorithm: 'EC_SIGN_ED25519', pem, pemCrc32c: String(crc32c(Buffer.from(pem))) });
    }
    if (url.endsWith('/publicKey?publicKeyFormat=NIST_PQC')) {
      return reply({ name, algorithm: 'PQ_SIGN_ML_DSA_65', publicKeyFormat: 'NIST_PQC', publicKey: { data: Buffer.from(pq.publicKey).toString('base64'), crc32cChecksum: String(crc32c(pq.publicKey)) } });
    }
    if (url.endsWith(':asymmetricSign')) {
      const body = JSON.parse(String(init?.body));
      const data = new Uint8Array(Buffer.from(body.data, 'base64'));
      const verifiedDataCrc32c = String(crc32c(data)) === body.dataCrc32c;
      const signature = isEd
        ? await ed25519.signAsync(data, edSecret)
        : ml_dsa65.sign(data, pq.secretKey, fake.mlDsaContext ? { context: fake.mlDsaContext } : undefined);
      return reply({ name, signature: Buffer.from(signature).toString('base64'), signatureCrc32c: String(crc32c(signature)), verifiedDataCrc32c });
    }
    return json({}, 404);
  };
  return fake;
}
