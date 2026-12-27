import { encryptionService } from '@atp/shared';
import { StorageService } from '../storage';
import { ConflictError } from '../../errors';

/** What each write sends to the database. CI has no PostgreSQL; identity-routes.test.ts runs the same code on one. */
function storageWith(rows: unknown[]) {
  const storage = new StorageService({ connectionString: 'postgres://unused.invalid/none' });
  const query = jest.fn(async (_sql: string, _values?: unknown[]) => ({ rows }));
  (storage as any).db = { query };
  return { storage, query };
}
const doc = { id: 'did:atp:x', created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z' } as any;

describe('identity storage writes', () => {
  it('registration can only insert', async () => {
    const { storage, query } = storageWith([]);
    expect(await storage.insertDIDDocument(doc)).toBe(false);
    expect(query.mock.calls[0][0]).toMatch(/ON CONFLICT \(did\) DO NOTHING/);
    expect(query.mock.calls[0][0]).not.toMatch(/UPDATE/);
  });

  it('a change applies only to the record it was made from', async () => {
    const { storage, query } = storageWith([]);
    expect(await storage.replaceDIDDocument(doc, { ...doc, service: [] })).toBe(false);
    expect(query.mock.calls[0][0]).toMatch(/WHERE did = \$1 AND document = \$3::jsonb/);
  });

  it('a rotated private key is stored encrypted', async () => {
    const { storage, query } = storageWith([{ did: 'did:atp:x' }]);
    const pair = await storage.rotateKey('did:atp:x');
    const written = query.mock.calls.map((call) => JSON.stringify(call[1])).join();
    expect(written).not.toContain(pair.privateKey);
    const metadata = JSON.parse(query.mock.calls[1][1]![1] as string);
    expect(encryptionService.decrypt(metadata.privateKey)).toBe(pair.privateKey);
  });

  it('refuses to rotate a key it does not hold', async () => {
    await expect(storageWith([]).storage.rotateKey('did:atp:x')).rejects.toThrow(ConflictError);
  });
});
