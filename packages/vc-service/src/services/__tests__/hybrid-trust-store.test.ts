/**
 * Status store contract, run against the in-memory store always and against
 * PostgreSQL when ATP_TEST_DATABASE_URL points at a database (the PostgreSQL
 * block is skipped, and reported as skipped, when it does not).
 */
import { Pool } from 'pg';
import { InMemoryHybridTrustStore, PgHybridTrustStore, type HybridTrustStore } from '../hybrid-trust-store.js';

const LIST = 'https://issuer.test.example/vc/trust/status/1';

function contract(name: string, make: () => Promise<HybridTrustStore>, enabled = true) {
  (enabled ? describe : describe.skip)(`status store contract: ${name}`, () => {
    let store: HybridTrustStore;
    beforeAll(async () => { store = await make(); });
    const id = (n: string) => `urn:uuid:${name}-${n}-${Date.now()}`;

    it('allocates a distinct index inside the list for each credential', async () => {
      const seen = new Set<number>();
      for (let i = 0; i < 40; i++) {
        const a = await store.allocate(id(`a${i}`), LIST, 64);
        expect(a.statusIndex).toBeGreaterThanOrEqual(0);
        expect(a.statusIndex).toBeLessThan(64);
        expect(seen.has(a.statusIndex)).toBe(false);
        seen.add(a.statusIndex);
        expect(a.revokedAt).toBeNull();
      }
    });

    it('refuses a second allocation for the same credential id', async () => {
      const cid = id('dup');
      await store.allocate(cid, `${LIST}-dup`, 1024);
      await expect(store.allocate(cid, `${LIST}-dup`, 1024)).rejects.toThrow();
    });

    it('fails rather than loops when the list is full', async () => {
      const full = `${LIST}-full`;
      await store.allocate(id('f0'), full, 1);
      await expect(store.allocate(id('f1'), full, 1)).rejects.toThrow(/too full/);
    });

    it('revokes idempotently and lists revoked indexes per list', async () => {
      const list = `${LIST}-rev`;
      const a = await store.allocate(id('r1'), list, 4096);
      const b = await store.allocate(id('r2'), list, 4096);
      expect(await store.revokedIndexes(list)).toEqual([]);
      const first = await store.revoke(a.credentialId, new Date('2026-12-03T00:00:00Z'));
      const second = await store.revoke(a.credentialId, new Date('2026-12-04T00:00:00Z'));
      expect(first?.revokedAt).toBe('2026-12-03T00:00:00.000Z');
      expect(second?.revokedAt).toBe('2026-12-03T00:00:00.000Z');
      expect(await store.revokedIndexes(list)).toEqual([a.statusIndex]);
      expect((await store.get(b.credentialId))?.revokedAt).toBeNull();
      expect(await store.revoke('urn:uuid:unknown', new Date())).toBeNull();
      expect(await store.get('urn:uuid:unknown')).toBeNull();
    });
  });
}

contract('in memory', async () => new InMemoryHybridTrustStore());

const url = process.env.ATP_TEST_DATABASE_URL;
let pool: Pool | undefined;
contract('PostgreSQL', async () => {
  pool = new Pool({ connectionString: url });
  // Same definition as scripts/db/init-db.sql.
  await pool.query('CREATE SCHEMA IF NOT EXISTS atp_credentials');
  await pool.query(`CREATE TABLE IF NOT EXISTS atp_credentials.hybrid_trust_status (
    credential_id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL,
    status_index INTEGER NOT NULL CHECK (status_index >= 0),
    issued_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMP WITH TIME ZONE,
    UNIQUE (list_id, status_index))`);
  await pool.query('TRUNCATE atp_credentials.hybrid_trust_status');
  return new PgHybridTrustStore(pool);
}, Boolean(url));
afterAll(async () => { await pool?.end(); });
