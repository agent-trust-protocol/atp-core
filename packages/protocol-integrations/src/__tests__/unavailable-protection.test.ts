import { ACPSecurityWrapper } from '../acp/security-wrapper';
import { ACPAdapter } from '../acp/adapter';
import { AGPSecurityWrapper } from '../agp/security-wrapper';
import { AGPAdapter } from '../agp/adapter';
import { AGPGateway } from '../agp/gateway';

// Both wrappers and adapters start interval timers.
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const DID = 'did:atp:example.com:agent';
const common = {
  enableAuditLogging: false,
  trustedAgents: [],
  maxMessageSize: 10_000,
  rateLimitPerAgent: 100,
  database: {},
};
const agpOff = {
  ...common,
  enforceAuthentication: false,
  requireEncryption: false,
  quantumSafeEnabled: false,
  enableRateLimit: false,
  sessionTimeout: 60_000,
};
const acpOff = {
  ...common,
  enforceAuthentication: false,
  requireQuantumSafeSignatures: false,
  conversationTimeout: 60_000,
};
const agpMessage = {
  messageId: 'm1', messageType: 'REQUEST', sourceAgent: 'a', targetAgent: 'b',
  payload: { amount: 100 }, priority: 1, timestamp: 0,
};
const acpMessage = {
  id: 'm1', performative: 'request', sender: 'a', receiver: 'b', content: { amount: 100 }, timestamp: new Date(0),
};
const trusted = { evaluateAgent: async () => ({ score: 1, level: 'high' }) };
function build(Wrapper: any, config: any): any {
  const w = new Wrapper(config);
  w.trustEngine = trusted;
  return w;
}

describe.each([
  ['AGP', AGPSecurityWrapper, agpOff, ['enforceAuthentication', 'requireEncryption', 'quantumSafeEnabled']],
  ['ACP', ACPSecurityWrapper, acpOff, ['enforceAuthentication', 'requireQuantumSafeSignatures']],
] as [string, any, any, string[]][])('%s protections that do not exist', (_name, Wrapper, off, settings) => {
  it.each(settings)('refuses to start with %s on, missing or not a boolean', (setting) => {
    for (const value of [true, undefined, 'false', 0]) {
      expect(() => new Wrapper({ ...off, [setting]: value })).toThrow(setting);
    }
  });

  it('starts when each is explicitly off', () => {
    expect(() => new Wrapper(off)).not.toThrow();
  });
});

it('a gateway refused at startup leaves no timer running', () => {
  const config: any = { security: { ...agpOff, requireEncryption: true } };
  expect(() => new AGPGateway(config)).toThrow('requireEncryption');
  expect(jest.getTimerCount()).toBe(0);
});

describe('what the messages claim', () => {
  it('AGP wrapper: sends the payload as it is and claims no protection', async () => {
    const out = await build(AGPSecurityWrapper, agpOff).secureMessage(agpMessage, DID, 'private');
    expect(out.payload).toEqual({ amount: 100 });
    expect(out.atpHeaders.signature).toBe('');
    expect(out.atpHeaders).not.toHaveProperty('encryptionMethod');
    expect(Object.values(out.securityContext)).toEqual([false, false, false, false]);
  });

  it('ACP wrapper: claims no protection', async () => {
    const out = await build(ACPSecurityWrapper, acpOff).secureMessage(acpMessage, DID, 'private');
    expect(out.atpHeaders.signature).toBe('');
    expect(out.envelope.encrypted).toBe(false);
  });

  it('AGP adapter: a message is not labelled encrypted, authenticated or verified', async () => {
    const adapter = new AGPAdapter();
    await adapter.registerAgent({ agentId: 'b' } as any);
    const sent = new Promise<any>((resolve) => adapter.once('messageSent', resolve));
    await adapter.sendMessage(agpMessage as any, DID, 'private');
    const out = await sent;
    expect(out.payload).toEqual({ amount: 100 });
    expect(out.atpHeaders.trustLevel).toBe('unverified');
    expect(out.atpHeaders).not.toHaveProperty('encryptionMethod');
    expect(out.securityContext).toMatchObject({ authenticated: false, authorized: false, encrypted: false });
  });

  it('ACP adapter: a message is not labelled encrypted or verified', async () => {
    const adapter = new ACPAdapter();
    const sent = new Promise<any>((resolve) => adapter.once('messageSent', resolve));
    await adapter.sendMessage(acpMessage as any, 'private', DID);
    const out = await sent;
    expect(out.envelope.encrypted).toBe(false);
    expect(out.atpHeaders.trustLevel).toBe('unverified');
  });
});

describe('what the receivers accept', () => {
  it('refuses messages marked encrypted', async () => {
    const agp = build(AGPSecurityWrapper, agpOff);
    const a = await agp.secureMessage(agpMessage, DID, '');
    expect(await agp.verifyMessage(a)).toMatchObject({ isValid: true });
    expect(await agp.verifyMessage({ ...a, securityContext: { ...a.securityContext, encrypted: true } }))
      .toMatchObject({ isValid: false, reason: expect.stringMatching(/not supported/) });

    const acp = build(ACPSecurityWrapper, { ...acpOff, conversationTimeout: Number.MAX_SAFE_INTEGER });
    const c = await acp.secureMessage(acpMessage, DID, '');
    expect(await acp.verifyMessage(c)).toMatchObject({ isValid: true });
    expect(await acp.verifyMessage({ ...c, envelope: { ...c.envelope, encrypted: true } }))
      .toMatchObject({ isValid: false, reason: expect.stringMatching(/not supported/) });
  });

  it('no longer has the stand-in signature and cipher', () => {
    for (const w of [AGPSecurityWrapper, ACPSecurityWrapper] as any[]) {
      expect(w.prototype.verifyQuantumSafeSignature).toBeUndefined();
      expect(w.prototype.createQuantumSafeSignature).toBeUndefined();
      expect(w.prototype.encryptPayload).toBeUndefined();
    }
  });
});
