/**
 * A saved local identity (atp-sdk/node loadOrCreateIdentity) and the error an
 * Agent gives when a call needs an ATP service that is not running.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'net';
import { createServer as createHttpServer, type IncomingMessage } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { Agent } from '../simple-agent';
import { ATPNetworkError, ATPServiceUnavailableError } from '../types';
import { CryptoUtils } from '../utils/crypto';
import { IdentityFileError, loadOrCreateIdentity } from '../utils/identity-file';
import * as sdk from '../index';
import * as node from '../node';

const posix = process.platform !== 'win32';
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'atp-identity-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A port with nothing listening on it: bind, note the port, close. */
async function closedPort(): Promise<number> {
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('loadOrCreateIdentity', () => {
  test('creates an identity once and returns the same DID and keys afterwards', async () => {
    const file = join(dir, '.atp', 'identity.json');
    const first = await loadOrCreateIdentity(file, { path: ['my-agent'] });
    expect(first.created).toBe(true);
    expect(first.did).toMatch(/^did:atp:localhost:my-agent:e1_[A-Za-z0-9_-]{43}:pq1_[A-Za-z0-9_-]{43}$/);
    const second = await loadOrCreateIdentity(file, { path: ['ignored-once-saved'] });
    expect(second).toEqual({ ...first, created: false });
    if (posix) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, '.atp')).mode & 0o777).toBe(0o700);
    }
  });

  test('writes the ATP CLI identity format', async () => {
    const file = join(dir, 'identity.json');
    const { did } = await loadOrCreateIdentity(file);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    expect(Object.keys(stored).sort()).toEqual(['created', 'did', 'ed25519', 'mlDsa65', 'version']);
    expect(stored.version).toBe(1);
    expect(stored.did).toBe(did);
    expect(did).toMatch(/^did:atp:localhost:agent:/);
    for (const pair of [stored.ed25519, stored.mlDsa65]) expect(Object.keys(pair).sort()).toEqual(['publicKey', 'secretKey']);
    expect(Buffer.from(stored.ed25519.publicKey, 'base64url')).toHaveLength(32);
    expect(Buffer.from(stored.mlDsa65.publicKey, 'base64url')).toHaveLength(1952);
  });

  test('refuses a file whose DID does not name its keys', async () => {
    const file = join(dir, 'identity.json');
    await loadOrCreateIdentity(file);
    const other = await loadOrCreateIdentity(join(dir, 'other.json'));
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...stored, did: other.did }), { mode: 0o600 });
    await expect(loadOrCreateIdentity(file)).rejects.toThrow(/does not name the public keys/);
  });

  test('refuses a file whose secret key does not match its public key', async () => {
    const file = join(dir, 'identity.json');
    await loadOrCreateIdentity(file);
    const otherFile = join(dir, 'other.json');
    await loadOrCreateIdentity(otherFile);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    const other = JSON.parse(readFileSync(otherFile, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...stored, ed25519: { ...stored.ed25519, secretKey: other.ed25519.secretKey } }), { mode: 0o600 });
    await expect(loadOrCreateIdentity(file)).rejects.toThrow(/secret key does not match/);
  });

  (posix ? test : test.skip)('refuses a key file other accounts can read', async () => {
    const file = join(dir, 'identity.json');
    await loadOrCreateIdentity(file);
    chmodSync(file, 0o644);
    await expect(loadOrCreateIdentity(file)).rejects.toThrow(IdentityFileError);
    await expect(loadOrCreateIdentity(file)).rejects.toThrow(/If you created it, run: chmod 600/);
    await expect(loadOrCreateIdentity(file)).rejects.toThrow(/If you did not create this file .* delete it/);
  });

  test('refuses an Ed25519 secret key of the wrong length with an IdentityFileError', async () => {
    const file = join(dir, 'identity.json');
    await loadOrCreateIdentity(file);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...stored, ed25519: { ...stored.ed25519, secretKey: 'AAAA' } }), { mode: 0o600 });
    await expect(loadOrCreateIdentity(file)).rejects.toThrow(/secret key does not match/);
  });

  test('refuses something that is not an identity file', async () => {
    const file = join(dir, 'identity.json');
    writeFileSync(file, '{"hello":"world"}', { mode: 0o600 });
    await expect(loadOrCreateIdentity(file)).rejects.toThrow(/not an ATP identity file/);
  });

  test('is exported from atp-sdk/node, not from the browser-facing root', () => {
    expect(node.loadOrCreateIdentity).toBe(loadOrCreateIdentity);
    expect((sdk as Record<string, unknown>).loadOrCreateIdentity).toBeUndefined();
    expect(sdk.ATPServiceUnavailableError).toBe(ATPServiceUnavailableError);
  });
});

describe('Agent with a saved identity', () => {
  test('keeps the saved DID and is standalone', async () => {
    const identity = await loadOrCreateIdentity(join(dir, 'identity.json'), { path: ['saved'] });
    const agent = await Agent.create('saved', { ...identity, serverUrl: `http://127.0.0.1:${await closedPort()}` });
    expect(agent.getDID()).toBe(identity.did);
    expect(agent.isStandalone()).toBe(true);
    expect(agent.isQuantumSafe()).toBe(true);
  });

  test('a DID on another domain is not marked standalone', async () => {
    const identity = await loadOrCreateIdentity(join(dir, 'identity.json'), { domain: 'agents.example.com' });
    const agent = await Agent.create('remote', identity);
    expect(agent.isStandalone()).toBe(false);
  });
});

describe('calls that need an ATP service that is not running', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  test('issueCredential names the vc-service, its URL and the variable that sets it', async () => {
    const port = await closedPort();
    process.env.ATP_CREDENTIALS_URL = `http://127.0.0.1:${port}`;
    const agent = await Agent.create('issuer', { ...(await loadOrCreateIdentity(join(dir, 'identity.json'))), serverUrl: `http://127.0.0.1:${await closedPort()}` });
    const error = await agent.issueCredential('did:atp:localhost:subject', 'verified-partner', { level: 'gold' }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ATPServiceUnavailableError);
    expect(error).toBeInstanceOf(ATPNetworkError);
    const e = error as ATPServiceUnavailableError;
    expect(e.code).toBe('NETWORK_ERROR');
    expect(e.service).toBe('vc-service');
    expect(e.url).toBe(`http://127.0.0.1:${port}`);
    expect(e.envVar).toBe('ATP_CREDENTIALS_URL');
    expect(e.operation).toBe('issueCredential');
    expect(e.message).toContain(`issueCredential() needs the ATP vc-service at http://127.0.0.1:${port}`);
    expect(e.message).toContain('ECONNREFUSED');
    expect(e.message).toContain('This agent is standalone');
    expect(e.message).toContain('docker compose up -d');
    expect(e.message).toContain('ATP_CREDENTIALS_URL');
    expect(e.message).not.toMatch(/^Network error/);
  });

  test('a dropped connection says the call may have gone through, not that nothing answered', async () => {
    // Reads the request, then drops the connection without answering: the
    // service got the call, and the client sees ECONNRESET.
    const dropper: Server = createServer((socket) => { socket.once('data', () => socket.destroy()); });
    await new Promise<void>((resolve) => dropper.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = dropper.address() as { port: number };
      process.env.ATP_CREDENTIALS_URL = `http://127.0.0.1:${port}`;
      const agent = await Agent.create('issuer', { ...(await loadOrCreateIdentity(join(dir, 'identity.json'))), serverUrl: `http://127.0.0.1:${await closedPort()}` });
      const error = await agent.issueCredential('did:atp:localhost:subject', 'verified-partner', { level: 'gold' }).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(ATPNetworkError);
      expect(error).not.toBeInstanceOf(ATPServiceUnavailableError);
      expect((error as Error).message).toContain('issueCredential() lost its connection to the ATP vc-service');
      expect((error as Error).message).toContain('check before retrying');
    } finally {
      await new Promise<void>((resolve) => dropper.close(() => resolve()));
    }
  });

  test('grantCapability names the permission-service', async () => {
    const port = await closedPort();
    process.env.ATP_PERMISSIONS_URL = `http://127.0.0.1:${port}`;
    const agent = await Agent.create('granter', { ...(await loadOrCreateIdentity(join(dir, 'identity.json'))), serverUrl: `http://127.0.0.1:${await closedPort()}` });
    await expect(agent.grantCapability('did:atp:localhost:other', 'read')).rejects.toMatchObject({
      name: 'ATPServiceUnavailableError', service: 'permission-service', envVar: 'ATP_PERMISSIONS_URL', operation: 'grantCapability',
    });
  });
});

describe('a saved standalone identity with an audit service running', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  test('sends audit events to the audit service, with a signed token that does not carry the key', async () => {
    const seen: Array<{ method?: string; url?: string; authorization?: string }> = [];
    const audit = createHttpServer((req: IncomingMessage, res) => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
      req.resume();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: true, data: { events: [] } }));
    });
    await new Promise<void>((resolve) => audit.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = audit.address() as { port: number };
      process.env.ATP_AUDIT_URL = `http://127.0.0.1:${port}`;
      const file = join(dir, 'identity.json');
      const identity = await loadOrCreateIdentity(file);
      const agent = await Agent.create('audited', { ...identity, serverUrl: `http://127.0.0.1:${await closedPort()}` });
      expect(agent.isStandalone()).toBe(true);

      await agent.establishTrust('did:atp:localhost:other', 0.5);

      const posted = seen.filter((r) => r.method === 'POST' && r.url?.includes('/audit/log'));
      expect(posted).toHaveLength(1);
      const token = posted[0].authorization!.replace(/^Bearer /, '');
      expect(token).not.toContain(identity.privateKey.slice(0, 64));
      const [header, payload, signature] = token.split('.');
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      const edPublic = new Uint8Array(Buffer.from(stored.ed25519.publicKey, 'base64url'));
      expect(await CryptoUtils.verifyEd25519(`${header}.${payload}`, new Uint8Array(Buffer.from(signature, 'base64url')), edPublic)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => audit.close(() => resolve()));
    }
  });
});
