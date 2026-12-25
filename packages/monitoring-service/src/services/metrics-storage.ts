/**
 * ATP™ Monitoring Service - Metrics Storage
 */

import Database from 'better-sqlite3';
import { SystemMetrics, MetricsQuery } from '../types/metrics.js';

interface MetricsRow {
  data: string;
}

export class MetricsStorage {
  // better-sqlite3 opens and runs synchronously. Opening and schema creation are
  // deferred to a microtask so a failure surfaces as a rejection on the first
  // call, as it did with the callback-based driver, rather than as a throw from
  // the constructor.
  private ready: Promise<Database.Database>;

  constructor(dbPath = 'monitoring.db') {
    this.ready = Promise.resolve().then(() => this.initializeDatabase(dbPath));
  }

  private initializeDatabase(dbPath: string): Database.Database {
    const db = new Database(dbPath);
    try {
      // Create metrics table
      db.exec(`
        CREATE TABLE IF NOT EXISTS metrics (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          data TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Create index on timestamp for faster queries
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_metrics_timestamp
        ON metrics(timestamp)
      `);
    } catch (error) {
      db.close();
      throw error;
    }

    console.log('✓ Monitoring database initialized');
    return db;
  }

  async storeMetrics(metrics: SystemMetrics): Promise<void> {
    const db = await this.ready;
    try {
      db.prepare('INSERT INTO metrics (timestamp, data) VALUES (?, ?)')
        .run(metrics.timestamp, JSON.stringify(metrics));
    } catch (err) {
      console.error('Failed to store metrics:', err);
      throw err;
    }
  }

  async getMetricsHistory(query: MetricsQuery): Promise<SystemMetrics[]> {
    const db = await this.ready;
    // Calculate time range
    const now = new Date();
    let startTime: Date;

    switch (query.timeRange) {
      case 'hour':
        startTime = new Date(now.getTime() - 60 * 60 * 1000);
        break;
      case 'day':
        startTime = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        break;
      case 'week':
        startTime = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        break;
      case 'month':
        startTime = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        break;
      default:
        startTime = new Date(now.getTime() - 24 * 60 * 60 * 1000); // Default to day
    }

    try {
      const rows = db.prepare<[string, number], MetricsRow>(`
        SELECT data FROM metrics
        WHERE timestamp >= ? AND json_extract(data, '$.schemaVersion') = 2
        ORDER BY timestamp DESC
        LIMIT ?
      `).all(startTime.toISOString(), query.limit || 100);
      return rows.map((row): SystemMetrics => JSON.parse(row.data));
    } catch (err) {
      console.error('Failed to get metrics history:', err);
      return [];
    }
  }

  async getLatestMetrics(): Promise<SystemMetrics | null> {
    const db = await this.ready;
    try {
      const row = db.prepare<[], MetricsRow>(
        "SELECT data FROM metrics WHERE json_extract(data, '$.schemaVersion') = 2 ORDER BY timestamp DESC LIMIT 1"
      ).get();
      return row ? JSON.parse(row.data) : null;
    } catch (error) {
      console.error('Failed to get latest metrics:', error);
      return null;
    }
  }

  async cleanup(): Promise<void> {
    const db = await this.ready;
    // Keep only last 30 days of data
    const cutoffDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    try {
      db.prepare('DELETE FROM metrics WHERE timestamp < ?').run(cutoffDate.toISOString());
      console.log('✓ Cleaned up old monitoring data');
    } catch (err) {
      console.error('Failed to cleanup metrics:', err);
    }
  }

  async close(): Promise<void> {
    const db = await this.ready;
    db.close();
  }
}
