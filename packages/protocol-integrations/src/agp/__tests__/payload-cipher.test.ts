import { AGPSecurityWrapper } from '../security-wrapper';

// The private methods are exercised without constructing the wrapper, which needs live services.
const proto = AGPSecurityWrapper.prototype as any;
const self = { payloadKey: proto.payloadKey };
const did = 'did:atp:example.com:agent';

describe('AGP payload cipher', () => {
  it('round-trips on current Node and never repeats a ciphertext', async () => {
    const payload = { action: 'transfer', amount: 100 };
    const a = await proto.encryptPayload.call(self, payload, did);
    const b = await proto.encryptPayload.call(self, payload, did);
    expect(a).not.toEqual(b);
    expect(await proto.decryptPayload.call(self, a, did)).toEqual(payload);
  });

  it('refuses a payload that was changed in transit', async () => {
    const sealed: string = await proto.encryptPayload.call(self, { amount: 100 }, did);
    const flipped = sealed.slice(0, -2) + (sealed.endsWith('00') ? '01' : '00');
    await expect(proto.decryptPayload.call(self, flipped, did)).rejects.toThrow();
    await expect(proto.decryptPayload.call(self, 'abcd', did)).rejects.toThrow(/too short/);
  });

  it('refuses a payload sealed for another agent', async () => {
    const sealed = await proto.encryptPayload.call(self, { amount: 100 }, did);
    await expect(proto.decryptPayload.call(self, sealed, did + '2')).rejects.toThrow();
  });
});
