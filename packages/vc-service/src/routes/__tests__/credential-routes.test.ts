import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { CredentialController } from '../../controllers/credential';
import { CredentialService } from '../../services/credential';
import { VC_LEGACY_AUDIENCE, VC_REVOKE_SCOPE, VC_SCHEMA_SCOPE, createCredentialRouter } from '../credential';

const SECRET = 'vc-legacy-test-secret-aaaaaaaaaaaaaaaaaaa';
const ISSUER = 'did:atp:issuer';
const token = (scope: string) =>
  jwt.sign({ scopes: [scope] }, SECRET, { algorithm: 'HS256', subject: 'ops', audience: VC_LEGACY_AUDIENCE, expiresIn: 60 });

describe('single-key /vc routes', () => {
  let server: http.Server;
  let base: string;
  const storage = {
    getCredential: jest.fn(async () => ({ id: 'urn:c1', issuer: ISSUER })),
    revokeCredential: jest.fn(async () => undefined),
    storeSchema: jest.fn(async () => undefined),
    getSchema: jest.fn(async () => null),
    listSchemas: jest.fn(async () => []),
    storeCredential: jest.fn(async () => undefined),
  };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use(createCredentialRouter(new CredentialController(new CredentialService(storage as any)), { jwtSecret: SECRET }));
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const post = (path: string, body: unknown, bearer?: string) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    }).then((r) => r.status);

  it("attack: revoke someone's credential by naming its issuer", async () => {
    expect(await post('/vc/revoke/urn:c1', { issuerDid: ISSUER })).toBe(401);
    expect(await post('/vc/revoke/urn:c1', { issuerDid: ISSUER }, token(VC_SCHEMA_SCOPE))).toBe(403);
    expect(storage.revokeCredential).not.toHaveBeenCalled();
    expect(await post('/vc/revoke/urn:c1', { issuerDid: ISSUER }, token(VC_REVOKE_SCOPE))).toBe(200);
    expect(storage.revokeCredential).toHaveBeenCalledTimes(1);
  });

  it('attack: overwrite a schema, or store a credential, without signing in', async () => {
    expect(await post('/vc/schemas', { id: 's1', name: 'X', properties: {} })).toBe(401);
    expect(await post('/vc/issue', { schemaId: 's1', issuerDid: ISSUER })).toBe(401);
    expect(storage.storeSchema).not.toHaveBeenCalled();
    expect(storage.storeCredential).not.toHaveBeenCalled();
    expect(await post('/vc/schemas', { id: 's1', name: 'X', properties: {} }, token(VC_SCHEMA_SCOPE))).toBe(201);
  });

  it('verifying and reading schemas stay open', async () => {
    expect(await post('/vc/verify', { credential: { type: [] } })).toBe(200);
    expect((await fetch(`${base}/vc/schemas`)).status).toBe(200);
  });
});
