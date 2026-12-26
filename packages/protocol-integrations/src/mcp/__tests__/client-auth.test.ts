import type { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { ATPMCPServer } from '../server';
import { QuantumSafeMCPServer } from '../quantum-safe-server';
import { EXAMPLE_TOOLS } from '../example-tools';
import { MCP_AUDIENCE, MCP_CONNECT_SCOPE } from '../client-auth';
import { A2ABridge } from '../../a2a/bridge';

const fetchReal = globalThis.fetch;

/** Connects to the real MCP server and A2A bridge the way an attacker would. */

const SECRET = 'integrations-test-secret-aaaaaaaaaaaaaaaa';
const CLAIMED = {
  'x-atp-did': 'did:atp:someone-else',
  'x-atp-trust-level': 'enterprise',
  'x-atp-auth-method': 'did-signature',
  'x-atp-session-id': 's1',
};
const token = (trustLevel: unknown, secret = SECRET, scopes = [MCP_CONNECT_SCOPE], expiresIn = 60) =>
  jwt.sign({ scopes, trustLevel }, secret, { algorithm: 'HS256', subject: 'did:atp:real', audience: MCP_AUDIENCE, expiresIn });

describe.each([
  ['standard', ATPMCPServer],
  ['quantum-safe', QuantumSafeMCPServer],
] as const)('MCP server client authentication (%s)', (kind, Server) => {
  let mcp: ATPMCPServer | QuantumSafeMCPServer;
  let url: string;

  beforeEach(async () => {
    for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
    // The server reports to an audit service; none runs here.
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no audit service in this test'));
    process.env.ATP_INTEGRATIONS_JWT_SECRET = SECRET;
    mcp = new Server({
      name: 't', version: '0', description: '',
      capabilities: { tools: { listChanged: true }, resources: { subscribe: false, listChanged: false }, prompts: { listChanged: false }, logging: { level: 'info' } },
      atpConfig: { serverDID: 'did:atp:server', trustLevel: 'verified', supportedAuthMethods: ['did-jwt'], auditEndpoint: '', rateLimits: { globalRequestsPerMinute: 1, perClientRequestsPerMinute: 1 } },
    });
    EXAMPLE_TOOLS.forEach((tool) => mcp.registerTool(tool));
    await mcp.start(0);
    url = `ws://127.0.0.1:${((mcp as any).server.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    mcp.stop();
    delete process.env.ATP_INTEGRATIONS_JWT_SECRET;
    jest.restoreAllMocks();
  });

  /** Resolves with the reply, or with the close code when the server hangs up. */
  const callTool = (headers: Record<string, string>, name: string) =>
    new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      ws.on('open', () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })));
      ws.on('message', (data) => { resolve(JSON.parse(data.toString())); ws.close(); });
      ws.on('close', (code) => resolve({ closed: code }));
      ws.on('error', reject);
    });

  it('attack: claim another DID and the top trust level in headers', async () => {
    expect(await callTool(CLAIMED, 'admin_user_management')).toEqual({ closed: 1008 });
  });

  it.each([
    ['a token signed with another secret', () => token('enterprise', 'some-other-secret-bbbbbbbbbbbbbbbbbbbbb')],
    ['a token without the connect scope', () => token('enterprise', SECRET, [])],
    ['a token with an unknown trust level', () => token('root')],
  ])('refuses %s', async (_name, make) => {
    expect(await callTool({ ...CLAIMED, authorization: `Bearer ${make()}` }, 'weather_info')).toEqual({ closed: 1008 });
  });

  it('refuses everyone when no secret is configured', async () => {
    delete process.env.ATP_INTEGRATIONS_JWT_SECRET;
    expect(await callTool({ authorization: `Bearer ${token('enterprise')}` }, 'weather_info')).toEqual({ closed: 1008 });
  });

  it('hangs up when the token expires', async () => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token('enterprise', SECRET, [MCP_CONNECT_SCOPE], 1)}` } });
    expect(await new Promise((resolve) => ws.on('close', resolve))).toBe(1008);
  });

  it('attack: register a tool without signing in', async () => {
    const r = await fetchReal(`${url.replace('ws', 'http')}/tools/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"evil"}' });
    // The standard server closes the route when MCP_TOOLS_API_KEY is unset (500).
    expect(r.status).toBe(kind === 'standard' ? 500 : 401);
  });

  it("uses the token's DID and level, whatever the headers claim", async () => {
    const headers = { ...CLAIMED, authorization: `Bearer ${token('basic')}` };
    expect((await callTool(headers, 'admin_user_management')).error.message).toMatch(/Insufficient trust level/);
    expect((await callTool(headers, 'weather_info')).result).toMatchObject({ executedBy: 'did:atp:real', trustLevel: 'basic' });
  });
});

it('A2A bridge: profiles, handshakes and mailboxes are closed without a service token', async () => {
  for (const m of ['log', 'warn'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  process.env.ATP_INTEGRATIONS_JWT_SECRET = SECRET;
  const server = new A2ABridge().getApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const status = (method: string, path: string) => fetch(`${base}${path}`, { method }).then((r) => r.status);
  try {
    for (const [method, path] of [
      ['POST', '/a2a/register'], ['DELETE', '/a2a/unregister/did:atp:x'], ['POST', '/a2a/handshake'],
      ['POST', '/a2a/message'], ['GET', '/a2a/messages/did:atp:x'], ['DELETE', '/a2a/session/s1'], ['GET', '/A2A/messages/did:atp:x'],
    ]) expect([method, path, await status(method, path)]).toEqual([method, path, 401]);
    expect(await status('GET', '/a2a/health')).toBe(200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    delete process.env.ATP_INTEGRATIONS_JWT_SECRET;
    jest.restoreAllMocks();
  }
});
