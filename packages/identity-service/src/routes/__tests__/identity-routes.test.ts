import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { IdentityController } from '../../controllers/identity';
import { IdentityService } from '../../services/identity';
import { servicesProofMessage, type DIDDocument, type Service } from '../../models/did';
import { StorageService } from '../../services/storage';
import { ConflictError } from '../../errors';
import { CryptoUtils } from '../../utils/crypto';
import { IDENTITY_SERVICE_AUDIENCE, ROTATE_KEYS_SCOPE, TRUST_LEVEL_SCOPE, createIdentityRouter } from '../identity';

/**
 * The attacks from the December 2026 premortem, sent over HTTP to the real
 * routes, controller and service. The database is an in-memory stand-in, and
 * the same tests also run against PostgreSQL when ATP_TEST_DATABASE_URL names
 * one that holds scripts/db/init-db.sql. They only add records.
 */

const SECRET = 'identity-test-secret-aaaaaaaaaaaaaaaaaaaa';

const token = (scope: string, sub = 'operator') =>
  jwt.sign({ scopes: [scope] }, SECRET, { algorithm: 'HS256', subject: sub, audience: IDENTITY_SERVICE_AUDIENCE, expiresIn: 60 });

type Storage = Pick<
  StorageService,
  | 'insertDIDDocument' | 'replaceDIDDocument' | 'storeDIDDocument' | 'getDIDDocument'
  | 'storeKeyPair' | 'rotateKey' | 'listDIDs'
>;

// Like JSONB, forget the order of an object's keys.
const jsonb = (v: any): any =>
  Array.isArray(v)
    ? v.map(jsonb)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, jsonb(v[k])]))
      : v;

function memoryStorage(): Storage {
  const docs = new Map<string, string>();
  const keys = new Map<string, any>();
  const text = (d: DIDDocument) => JSON.stringify(jsonb(JSON.parse(JSON.stringify(d))));
  return {
    insertDIDDocument: async (d) => (docs.has(d.id) ? false : (docs.set(d.id, text(d)), true)),
    replaceDIDDocument: async (previous, next) =>
      docs.get(previous.id) === text(previous) ? (docs.set(next.id, text(next)), true) : false,
    storeDIDDocument: async (d) => void docs.set(d.id, text(d)),
    getDIDDocument: async (did) => (docs.has(did) ? JSON.parse(docs.get(did)!) : null),
    storeKeyPair: async (k) => void keys.set(k.did, k),
    rotateKey: async (did) => {
      if (!keys.has(did)) throw new ConflictError('holds its own key');
      const pair = await CryptoUtils.generateKeyPair();
      keys.set(did, { ...keys.get(did), ...pair });
      return pair;
    },
    listDIDs: async () => [...docs.keys()],
  };
}

const databaseUrl = process.env.ATP_TEST_DATABASE_URL;
const stores: Array<[string, () => Storage]> = [['memory', memoryStorage]];
if (databaseUrl) stores.push(['PostgreSQL', () => new StorageService({ connectionString: databaseUrl, ssl: false })]);

describe.each(stores)('identity routes (%s)', (_name, makeStorage) => {
  let server: http.Server;
  let base: string;
  let storage: Storage;

  async function start(jwtSecret: string | undefined) {
    storage = makeStorage();
    const app = express();
    app.use(express.json());
    app.use(createIdentityRouter(new IdentityController(new IdentityService(storage as any)), { jwtSecret }));
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const send = async (method: string, path: string, body?: unknown, bearer?: string) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const record = async (did: string) => JSON.stringify(await storage.getDIDDocument(did));

  const victimKey = async () => {
    const pair = await CryptoUtils.generateKeyPair();
    const r = await send('POST', '/identity/register', { publicKey: pair.publicKey });
    expect(r.status).toBe(201);
    const did = r.body.data.did as string;
    return { ...pair, did, path: `/identity/${encodeURIComponent(did)}`, before: await record(did) };
  };

  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await start(SECRET);
  });
  const stop = async () => {
    await new Promise((resolve) => server.close(resolve));
    if (storage instanceof StorageService) await storage.close();
  };
  afterEach(async () => {
    await stop();
    jest.restoreAllMocks();
  });

  describe('attack: raise a trust level without signing in', () => {
    it.each(['POST', 'PUT'])('%s is refused and the record does not change', async (method) => {
      const v = await victimKey();
      const r = await send(method, `${v.path}/trust-level`, { trustLevel: 'enterprise' });
      expect(r.status).toBe(401);
      expect(await record(v.did)).toBe(v.before);
    });

    it('is refused with a rotate-keys token, and with one the agent holds for itself', async () => {
      const v = await victimKey();
      expect((await send('POST', `${v.path}/trust-level`, { trustLevel: 'enterprise' }, token(ROTATE_KEYS_SCOPE))).status).toBe(403);
      expect((await send('POST', `${v.path}/trust-level`, { trustLevel: 'enterprise' }, token(TRUST_LEVEL_SCOPE, v.did))).status).toBe(403);
      expect((await send('POST', `${v.path}/trust-level`, { trustLevel: 'enterprise' }, token(TRUST_LEVEL_SCOPE, `${v.did}#key-ed25519`))).status).toBe(403);
      expect(await record(v.did)).toBe(v.before);
    });

    it('works for an operator, and records who did it', async () => {
      const v = await victimKey();
      const r = await send('PUT', `${v.path}/trust-level`, { trustLevel: 'verified' }, token(TRUST_LEVEL_SCOPE, 'ops-1'));
      expect(r.status).toBe(200);
      const metadata = (await storage.getDIDDocument(v.did))!.metadata!;
      expect(metadata.trustLevel).toBe('verified');
      expect(metadata.additionalInfo).toMatchObject({ lastTrustLevelUpdateBy: 'ops-1', previousTrustLevel: 'untrusted' });
    });
  });

  describe('attack: replace the keys without signing in', () => {
    it('is refused and the keys do not change', async () => {
      const v = await victimKey();
      expect((await send('POST', `${v.path}/rotate-keys`)).status).toBe(401);
      expect((await send('POST', `${v.path}/rotate-keys`, {}, token(TRUST_LEVEL_SCOPE))).status).toBe(403);
      expect(await record(v.did)).toBe(v.before);
    });

    it('works for an operator on a key this service made', async () => {
      const made = (await send('POST', '/identity/register', { quantumSafe: false })).body.data;
      const r = await send('POST', `/identity/${encodeURIComponent(made.did)}/rotate-keys`, {}, token(ROTATE_KEYS_SCOPE));
      expect(r.status).toBe(200);
      const published = r.body.data.verificationMethod[0].publicKeyHex;
      expect(published).not.toBe(made.document.verificationMethod[0].publicKeyHex);
      expect((await storage.getDIDDocument(made.did))!.verificationMethod[0].publicKeyHex).toBe(published);
    });

    it('is refused for an agent that holds its own key, which nobody could use afterwards', async () => {
      const v = await victimKey();
      expect((await send('POST', `${v.path}/rotate-keys`, {}, token(ROTATE_KEYS_SCOPE))).status).toBe(409);
      expect(await record(v.did)).toBe(v.before);
    });
  });

  describe('attack: register over an existing identity', () => {
    const evil: Service[] = [{ id: 'svc', type: 'Agent', serviceEndpoint: 'https://attacker.example' }];
    const mine: Service[] = [{ id: 'svc', type: 'Agent', serviceEndpoint: 'https://owner.example' }];
    const at = (msFromNow = 0) => new Date(Date.now() + msFromNow).toISOString();

    const signed = async (key: { publicKey: string; privateKey: string }, services: Service[], servicesIssuedAt = at()) => {
      const did = CryptoUtils.generateDID(key.publicKey);
      const servicesProof = await CryptoUtils.sign(servicesProofMessage(did, services, servicesIssuedAt), key.privateKey);
      return { publicKey: key.publicKey, services, servicesProof, servicesIssuedAt };
    };
    const register = (body: unknown) => send('POST', '/identity/register', body);

    it("cannot attach the attacker's endpoint to a key they do not hold", async () => {
      const v = await victimKey();
      const attacker = await CryptoUtils.generateKeyPair();
      const forged = { ...(await signed(attacker, evil)), publicKey: v.publicKey };
      for (const body of [{ publicKey: v.publicKey, services: evil }, forged, { ...forged, servicesProof: 'zz' }]) {
        expect((await register(body)).status).toBe(400);
      }
      expect(await record(v.did)).toBe(v.before);
    });

    it.each([
      ['a list', evil],
      ['one object instead of a list', evil[0]],
      ['an object that looks like an empty list', { length: 0, 0: evil[0] }],
      ['text', 'https://attacker.example'],
      ['an entry with extra fields', [{ ...evil[0], serviceEndpointAlias: 'https://attacker.example' }]],
    ])('cannot do it first either, before the owner registers: %s', async (_shape, services) => {
      const { publicKey } = await CryptoUtils.generateKeyPair();
      expect((await register({ publicKey, services })).status).toBe(400);
      expect(await storage.getDIDDocument(CryptoUtils.generateDID(publicKey))).toBeNull();
    });

    it.each(['aa', 'aa'.repeat(33), `${'aa'.repeat(32)}zz`])('refuses a publicKey that is not 32 bytes of hex: %s', async (publicKey) => {
      expect((await send('POST', '/identity', { publicKey })).status).toBe(400);
    });

    it('cannot reset a trust level, and a returning agent keeps its own', async () => {
      const v = await victimKey();
      await send('POST', `${v.path}/trust-level`, { trustLevel: 'premium' }, token(TRUST_LEVEL_SCOPE));
      const r = await register({ publicKey: v.publicKey });
      expect(r.status).toBe(201);
      expect(r.body.data.document.metadata.trustLevel).toBe('premium');
      expect((await storage.getDIDDocument(v.did))!.metadata!.trustLevel).toBe('premium');
    });

    it('cannot lock the owner out by registering first, and the owner changes only the endpoints', async () => {
      const v = await victimKey();
      await send('POST', `${v.path}/trust-level`, { trustLevel: 'premium' }, token(TRUST_LEVEL_SCOPE));
      expect((await register(await signed(v, mine))).status).toBe(201);
      const after = (await storage.getDIDDocument(v.did))!;
      expect(after.service).toEqual(mine);
      expect(after.metadata!.trustLevel).toBe('premium');
      expect(after.verificationMethod[0].publicKeyHex).toBe(v.publicKey);
    });

    it('a captured signature cannot publish other endpoints, or bring an old list back', async () => {
      const v = await victimKey();
      const first = await signed(v, evil, at(-2000));
      expect((await register(first)).status).toBe(201);
      const second = await signed(v, mine, at(-1000));
      expect((await register(second)).status).toBe(201);
      expect((await register(second)).status).toBe(201); // the same agent, starting again
      expect((await register(first)).status).toBe(409);
      expect((await register({ ...second, services: evil })).status).toBe(400);
      expect((await register(await signed(v, evil, at(-6 * 60_000)))).status).toBe(400);
      expect((await register(await signed(v, evil, at(6 * 60_000)))).status).toBe(400);
      expect((await storage.getDIDDocument(v.did))!.service).toEqual(mine);
    });

    it('a key that was rotated away can no longer change the endpoints', async () => {
      const made = (await register({ quantumSafe: false })).body.data;
      const old = { publicKey: made.document.verificationMethod[0].publicKeyHex, privateKey: made.privateKey };
      const path = `/identity/${encodeURIComponent(made.did)}/rotate-keys`;
      expect((await send('POST', path, {}, token(ROTATE_KEYS_SCOPE))).status).toBe(200);
      expect((await register(await signed(old, evil))).status).toBe(409);
      expect((await storage.getDIDDocument(made.did))!.service).toEqual([]);
    });
  });

  describe('attack: an external DID that brings its own trust level', () => {
    it('is stored as untrusted, and cannot replace a level an operator set', async () => {
      const did = `did:web:attacker-${Date.now()}.example`;
      const resolver = http.createServer((_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ didDocument: { id: did, verificationMethod: [], metadata: { trustLevel: 'enterprise' } } }));
      });
      await new Promise<void>((resolve) => resolver.listen(0, '127.0.0.1', resolve));
      process.env.DID_UNIVERSAL_RESOLVER_URL = `http://127.0.0.1:${(resolver.address() as AddressInfo).port}`;
      try {
        expect((await send('GET', `/identity/${encodeURIComponent(did)}`)).body.data.metadata.trustLevel).toBe('untrusted');
        expect((await send('GET', `/identity/${encodeURIComponent(did)}/trust-info`)).body.data.currentLevel).toBe('untrusted');
      } finally {
        delete process.env.DID_UNIVERSAL_RESOLVER_URL;
        await new Promise((resolve) => resolver.close(resolve));
      }
    });
  });

  it('two operator changes at once both apply', async () => {
    const made = (await send('POST', '/identity/register', { quantumSafe: false })).body.data;
    const path = `/identity/${encodeURIComponent(made.did)}`;
    const [level, rotation] = await Promise.all([
      send('POST', `${path}/trust-level`, { trustLevel: 'basic' }, token(TRUST_LEVEL_SCOPE)),
      send('POST', `${path}/rotate-keys`, {}, token(ROTATE_KEYS_SCOPE)),
    ]);
    expect([level.status, rotation.status]).toEqual([200, 200]);
    const after = (await storage.getDIDDocument(made.did))!;
    expect(after.metadata!.trustLevel).toBe('basic');
    expect(after.verificationMethod[0].publicKeyHex).toBe(rotation.body.data.verificationMethod[0].publicKeyHex);
  });

  it('an unknown trust level is a 400', async () => {
    const v = await victimKey();
    expect((await send('POST', `${v.path}/trust-level`, { trustLevel: 'VERIFIED' }, token(TRUST_LEVEL_SCOPE))).status).toBe(400);
  });

  it('with no secret configured, writes are closed and the rest keeps working', async () => {
    await stop();
    await start(undefined);
    const v = await victimKey();
    expect((await send('POST', `${v.path}/trust-level`, { trustLevel: 'enterprise' }, token(TRUST_LEVEL_SCOPE))).status).toBe(503);
    expect((await send('POST', `${v.path}/rotate-keys`, {}, token(ROTATE_KEYS_SCOPE))).status).toBe(503);
    expect((await send('GET', v.path)).body.data.id).toBe(v.did);
    expect(await record(v.did)).toBe(v.before);
  });
});
