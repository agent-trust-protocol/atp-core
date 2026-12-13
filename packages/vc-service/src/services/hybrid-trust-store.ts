/**
 * Where a trust credential's revocation bit lives, and whether it is set.
 *
 * One row per issued credential: (credential id) -> (status list, index, revoked at).
 * Indexes are allocated at random inside the list, not sequentially, so a
 * credential's index does not reveal how many were issued or in what order.
 */
import { randomInt } from 'crypto';
import type { Pool } from 'pg';

export interface StatusAllocation {
  credentialId: string;
  listId: string;
  statusIndex: number;
  revokedAt: string | null;
}

export interface HybridTrustStore {
  /** Reserve a free index in the list for a new credential. Throws when the list is full. */
  allocate(credentialId: string, listId: string, sizeInBits: number): Promise<StatusAllocation>;
  get(credentialId: string): Promise<StatusAllocation | null>;
  /** Mark revoked. Idempotent: a second call keeps the first timestamp. Null when the id is unknown. */
  revoke(credentialId: string, at: Date): Promise<StatusAllocation | null>;
  /** Sorted indexes currently revoked in a list. */
  revokedIndexes(listId: string): Promise<number[]>;
  /** Throws with an actionable message when the store cannot be used (for example the table is missing). */
  assertReady?(): Promise<void>;
}

const MAX_ALLOCATION_ATTEMPTS = 64;

/** Process-local store. For tests and single-process sandboxes only: state is lost on restart. */
export class InMemoryHybridTrustStore implements HybridTrustStore {
  private readonly byId = new Map<string, StatusAllocation>();
  private readonly taken = new Map<string, Set<number>>();

  async allocate(credentialId: string, listId: string, sizeInBits: number): Promise<StatusAllocation> {
    if (this.byId.has(credentialId)) throw new Error('credential id already has a status allocation');
    const used = this.taken.get(listId) ?? new Set<number>();
    this.taken.set(listId, used);
    for (let attempt = 0; attempt < MAX_ALLOCATION_ATTEMPTS; attempt++) {
      const statusIndex = randomInt(0, sizeInBits);
      if (used.has(statusIndex)) continue;
      used.add(statusIndex);
      const allocation = { credentialId, listId, statusIndex, revokedAt: null };
      this.byId.set(credentialId, allocation);
      return { ...allocation };
    }
    throw new Error('status list is too full to allocate an index');
  }

  async get(credentialId: string): Promise<StatusAllocation | null> {
    const found = this.byId.get(credentialId);
    return found ? { ...found } : null;
  }

  async revoke(credentialId: string, at: Date): Promise<StatusAllocation | null> {
    const found = this.byId.get(credentialId);
    if (!found) return null;
    if (found.revokedAt === null) found.revokedAt = at.toISOString();
    return { ...found };
  }

  async revokedIndexes(listId: string): Promise<number[]> {
    return [...this.byId.values()]
      .filter((a) => a.listId === listId && a.revokedAt !== null)
      .map((a) => a.statusIndex)
      .sort((x, y) => x - y);
  }
}

/** PostgreSQL store. Table: atp_credentials.hybrid_trust_status (see scripts/db/init-db.sql). */
export class PgHybridTrustStore implements HybridTrustStore {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  /**
   * A database created before this feature has no status table; init-db.sql only runs on a new
   * database. Fail at start with the fix, instead of mounting routes that fail on first use.
   */
  async assertReady(): Promise<void> {
    try {
      await this.pool.query('SELECT 1 FROM atp_credentials.hybrid_trust_status LIMIT 0');
    } catch (e) {
      if ((e as { code?: string }).code === '42P01' || (e as { code?: string }).code === '3F000') {
        throw new Error('Table atp_credentials.hybrid_trust_status does not exist. Apply scripts/db/migrate-hybrid-trust-status.sql to this database before enabling the hybrid trust endpoints.');
      }
      throw e;
    }
  }

  private static row(r: { credential_id: string; list_id: string; status_index: number; revoked_at: Date | null }): StatusAllocation {
    return { credentialId: r.credential_id, listId: r.list_id, statusIndex: r.status_index, revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null };
  }

  async allocate(credentialId: string, listId: string, sizeInBits: number): Promise<StatusAllocation> {
    for (let attempt = 0; attempt < MAX_ALLOCATION_ATTEMPTS; attempt++) {
      const statusIndex = randomInt(0, sizeInBits);
      // The (list_id, status_index) unique constraint makes a collision a no-op; retry with a new index.
      const result = await this.pool.query(
        `INSERT INTO atp_credentials.hybrid_trust_status (credential_id, list_id, status_index)
         VALUES ($1, $2, $3)
         ON CONFLICT (list_id, status_index) DO NOTHING
         RETURNING credential_id, list_id, status_index, revoked_at`,
        [credentialId, listId, statusIndex]
      );
      if (result.rows.length === 1) return PgHybridTrustStore.row(result.rows[0]);
    }
    throw new Error('status list is too full to allocate an index');
  }

  async get(credentialId: string): Promise<StatusAllocation | null> {
    const result = await this.pool.query(
      'SELECT credential_id, list_id, status_index, revoked_at FROM atp_credentials.hybrid_trust_status WHERE credential_id = $1',
      [credentialId]
    );
    return result.rows.length === 1 ? PgHybridTrustStore.row(result.rows[0]) : null;
  }

  async revoke(credentialId: string, at: Date): Promise<StatusAllocation | null> {
    const result = await this.pool.query(
      `UPDATE atp_credentials.hybrid_trust_status
          SET revoked_at = COALESCE(revoked_at, $2)
        WHERE credential_id = $1
        RETURNING credential_id, list_id, status_index, revoked_at`,
      [credentialId, at]
    );
    return result.rows.length === 1 ? PgHybridTrustStore.row(result.rows[0]) : null;
  }

  async revokedIndexes(listId: string): Promise<number[]> {
    const result = await this.pool.query(
      'SELECT status_index FROM atp_credentials.hybrid_trust_status WHERE list_id = $1 AND revoked_at IS NOT NULL ORDER BY status_index',
      [listId]
    );
    return result.rows.map((r: { status_index: number }) => r.status_index);
  }
}
