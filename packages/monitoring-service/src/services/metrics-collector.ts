/**
 * ATP™ Monitoring Service - Metrics Collector
 *
 * Reports only what it measured. Anything it cannot measure is null, never zero or an estimate: a
 * monitoring service that fills gaps with plausible numbers hides the outage it exists to show.
 */

import { SystemMetrics, ServiceHealth } from '../types/metrics.js';

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export class MetricsCollector {
  private services: Array<{ name: string; url: string; expectedPath?: string }>;
  
  constructor() {
    this.services = [
      { 
        name: 'Identity Service', 
        url: process.env.ATP_IDENTITY_URL || 'http://localhost:3001',
        expectedPath: '/health'
      },
      { 
        name: 'Credential Service', 
        url: process.env.ATP_CREDENTIALS_URL || 'http://localhost:3002',
        expectedPath: '/health'
      },
      { 
        name: 'Permission Service', 
        url: process.env.ATP_PERMISSIONS_URL || 'http://localhost:3003',
        expectedPath: '/health'
      },
      { 
        name: 'RPC Gateway', 
        url: process.env.ATP_GATEWAY_URL || 'http://localhost:3000',
        expectedPath: '/health'
      },
      { 
        name: 'Audit Logger', 
        url: process.env.ATP_AUDIT_URL || 'http://localhost:3005',
        expectedPath: '/health'
      }
    ];
  }

  async collectMetrics(): Promise<SystemMetrics> {
    const timestamp = new Date().toISOString();
    
    // Collect service health
    const services = await this.checkServiceHealth();
    
    // Collect performance metrics
    const performance = await this.collectPerformanceMetrics(services);
    
    // Collect security metrics
    const security = this.collectSecurityMetrics();
    
    // Collect business metrics
    const business = await this.collectBusinessMetrics();

    return {
      schemaVersion: 2,
      timestamp,
      services,
      performance,
      security,
      business
    };
  }

  private async checkServiceHealth(): Promise<ServiceHealth[]> {
    const healthChecks = this.services.map(async (service) => {
      const startTime = Date.now();
      
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        
        const response = await fetch(service.url + (service.expectedPath || '/health'), {
          signal: controller.signal,
          headers: { 'User-Agent': 'ATP-Monitoring-Service/1.0' }
        });
        
        const responseTime = Date.now() - startTime;

        // The services answer 200 with status 'unhealthy' when their database is down.
        const report = await response.json().catch(() => null) as any;
        clearTimeout(timeoutId);
        const healthy = response.ok && report?.status === 'healthy';

        return {
          name: service.name,
          status: healthy ? 'online' as const : 'degraded' as const,
          uptime: null,
          lastCheck: new Date().toISOString(),
          responseTime,
          version: response.headers.get('x-atp-version') ?? undefined,
          url: service.url
        };
      } catch (error) {
        return {
          name: service.name,
          status: 'offline' as const,
          uptime: null,
          lastCheck: new Date().toISOString(),
          responseTime: Date.now() - startTime,
          url: service.url
        };
      }
    });

    return Promise.all(healthChecks);
  }

  private async collectPerformanceMetrics(services: ServiceHealth[]): Promise<SystemMetrics['performance']> {
    const answered = services.filter((s) => s.status !== 'offline').map((s) => s.responseTime);
    return {
      activeConnections: null,
      signaturesGenerated: null,
      avgResponseTime: answered.length > 0
        ? Math.round(answered.reduce((sum, ms) => sum + ms, 0) / answered.length)
        : null,
      requestsPerSecond: null,
      errorRate: null,
      memoryUsage: Math.round(process.memoryUsage().heapUsed / 1024 / 1024), // this service, in MB
      cpuUsage: Math.round((await this.getCPUUsage()) * 100) / 100 // this service
    };
  }

  /** No service reports these yet. null, not 0: "none seen" would claim that someone looked. */
  private collectSecurityMetrics(): SystemMetrics['security'] {
    return {
      trustTransactions: null,
      failedAuthentications: null,
      compromisedAgents: null,
      quantumThreats: null
    };
  }

  private async collectBusinessMetrics(): Promise<SystemMetrics['business']> {
    // Both endpoints may need credentials this service does not have; the figures are then null.
    const [identities, audit] = await Promise.all([
      this.fetchData(`${process.env.ATP_IDENTITY_URL || 'http://localhost:3001'}/identity`, 'data'),
      this.fetchData(`${process.env.ATP_AUDIT_URL || 'http://localhost:3005'}/audit/stats`, 'stats')
    ]);
    return {
      registeredAgents: Array.isArray(identities) ? identities.length : null,
      activeAgents: null,
      credentialsIssued: null,
      auditEvents: isCount(audit?.totalEvents) ? audit.totalEvents : null
    };
  }

  /** One member of a successful JSON response, or null when there was none. */
  private async fetchData(url: string, member: string): Promise<any> {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(5000),
        headers: { 'User-Agent': 'ATP-Monitoring-Service/1.0' }
      });
      if (!response.ok) return null;
      const body = await response.json() as any;
      return body?.success === true ? body[member] ?? null : null;
    } catch {
      return null;
    }
  }

  private async getCPUUsage(): Promise<number> {
    return new Promise((resolve) => {
      const startUsage = process.cpuUsage();
      const startTime = Date.now();
      
      setTimeout(() => {
        const currentUsage = process.cpuUsage(startUsage);
        const cpuPercent = (currentUsage.user + currentUsage.system) / ((Date.now() - startTime) * 1000);
        resolve(Math.min(cpuPercent * 100, 100)); // Cap at 100%
      }, 100);
    });
  }

  async getServiceMetrics(serviceName: string): Promise<any> {
    const service = this.services.find(s => s.name === serviceName);
    if (!service) {
      throw new Error(`Service ${serviceName} not found`);
    }

    try {
      const response = await fetch(`${service.url}/metrics`, {
        headers: { 'User-Agent': 'ATP-Monitoring-Service/1.0' }
      });
      
      if (response.ok) {
        return await response.json();
      }
    } catch (error) {
      console.warn(`Could not fetch metrics for ${serviceName}:`, error);
    }

    return {}; // Return empty metrics if service doesn't support them yet
  }
}