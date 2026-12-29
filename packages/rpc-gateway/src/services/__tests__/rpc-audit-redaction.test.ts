import { RPCService, redactSensitive } from '../rpc.js';

// The gateway records every RPC call in the audit log. It used to copy the
// call's params as they came, so a legacy vc.issue call put the issuer's
// private key into the audit event.

describe('gateway audit events carry no key material', () => {
  const realFetch = globalThis.fetch;
  let posts: { url: string; body: any }[];

  beforeEach(() => {
    posts = [];
    (globalThis as any).fetch = async (url: string, init?: any) => {
      if (init?.body) posts.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({}) } as any;
    };
  });

  it('redacts the issuer private key from a vc.issue audit event', async () => {
    const rpc = new RPCService();
    await rpc.handleRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'vc.issue',
        params: {
          schemaId: 's1',
          subject: 'did:atp:bob',
          claims: { name: 'Bob' },
          issuerDid: 'did:atp:issuer',
          issuerPrivateKey: 'aa'.repeat(32),
        },
      } as any,
      'did:atp:client'
    );
    (globalThis as any).fetch = realFetch;

    const audit = posts.filter(p => p.url.endsWith('/audit/log'));
    expect(audit.length > 0).toBe(true);
    const text = JSON.stringify(audit);
    expect(text.includes('aa'.repeat(32))).toBe(false);
    expect(audit[0].body.details.params.issuerPrivateKey).toBe('[redacted]');
    expect(audit[0].body.details.params.issuerDid).toBe('did:atp:issuer');
    // The service itself still gets the params it needs.
    const forwarded = posts.find(p => p.url.endsWith('/vc/issue'));
    expect(forwarded!.body.issuerPrivateKey).toBe('aa'.repeat(32));
  });

  it('redacts nested and differently named secrets, and keeps the rest', () => {
    const out = redactSensitive({
      keys: { privateKeyHex: 'x', mlDsaSecret: 'y', publicKey: 'pub' },
      list: [{ seed: 's' }, { note: 'ok' }],
      auth: { Authorization: 'Bearer t', api_key: 'k' },
      passphrase: 'p',
      count: 3,
    }) as any;
    expect(out.keys.privateKeyHex).toBe('[redacted]');
    expect(out.keys.mlDsaSecret).toBe('[redacted]');
    expect(out.keys.publicKey).toBe('pub');
    expect(out.list[0].seed).toBe('[redacted]');
    expect(out.list[1].note).toBe('ok');
    expect(out.auth.Authorization).toBe('[redacted]');
    expect(out.auth.api_key).toBe('[redacted]');
    expect(out.passphrase).toBe('[redacted]');
    expect(out.count).toBe(3);
  });

  it('leaves params without secrets unchanged', () => {
    const params = { did: 'did:atp:bob', scopes: ['read'] };
    expect(JSON.stringify(redactSensitive(params))).toBe(JSON.stringify(params));
    expect(redactSensitive(undefined)).toBe(undefined);
  });
});
