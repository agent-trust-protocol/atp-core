export { DatabaseManager } from './manager.js';
export { BaseStorage } from './base-storage.js';
export { createDatabaseConnection, healthCheck } from './utils.js';
export { resolveDatabaseTls } from './tls.js';
export type { DatabaseTlsOptions } from './tls.js';

// Re-export types for TypeScript
export type { DatabaseConfig, DatabaseConnection, QueryResult, TransactionCallback } from './types.js';
