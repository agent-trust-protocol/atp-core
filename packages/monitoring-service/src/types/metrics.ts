/**
 * ATP™ Monitoring Service - Types and Interfaces
 */

export interface ServiceHealth {
  name: string;
  status: 'online' | 'offline' | 'degraded';
  /** null: uptime over time is not tracked. */
  uptime: number | null;
  lastCheck: string;
  responseTime: number;
  version?: string;
  url: string;
}

/** null means not measured. It never means zero, and is never replaced by an estimate. */
export type Measured = number | null;

export interface SystemMetrics {
  /** 2: every number was measured. Records without it hold invented figures and are not returned. */
  schemaVersion: 2;
  timestamp: string;
  
  // Core Services
  services: ServiceHealth[];
  
  // Performance Metrics
  performance: {
    activeConnections: Measured;
    signaturesGenerated: Measured;
    /** Mean time of this round's health checks that were answered, in ms. */
    avgResponseTime: Measured;
    requestsPerSecond: Measured;
    errorRate: Measured;
    memoryUsage: number;
    cpuUsage: number;
  };
  
  // Security Metrics
  security: {
    trustTransactions: Measured;
    failedAuthentications: Measured;
    compromisedAgents: Measured;
    quantumThreats: Measured;
  };
  
  // Business Metrics
  business: {
    registeredAgents: Measured;
    activeAgents: Measured;
    credentialsIssued: Measured;
    auditEvents: Measured;
  };
}

export interface MetricsQuery {
  timeRange?: 'hour' | 'day' | 'week' | 'month';
  services?: string[];
  limit?: number;
}

export interface Alert {
  id: string;
  timestamp: string;
  level: 'info' | 'warning' | 'error' | 'critical';
  service: string;
  message: string;
  details: Record<string, any>;
  resolved: boolean;
  resolvedAt?: string;
}

export interface AlertRule {
  id: string;
  name: string;
  service: string;
  metric: string;
  condition: 'gt' | 'lt' | 'eq' | 'ne';
  threshold: number;
  enabled: boolean;
  notificationChannels: string[];
}