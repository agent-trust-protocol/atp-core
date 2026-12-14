/**
 * High-Availability Clustering System
 * Enterprise-grade clustering with load balancing, failover, and service discovery
 */

export {
  ClusterManager,
  NodeRole,
  NodeStatus,
  ClusterTopology,
  type ClusterNode,
  type NodeResources,
  type NodeHealth,
  type HealthCheck,
  type ClusterConfiguration,
  type AutoScalingConfig,
  type LoadBalancingConfig,
  type FailoverConfig,
  type ConsensusConfig,
  type ClusterSecurityConfig,
  type ClusterMonitoringConfig,
  type ClusterEvent,
  ClusterEventType,
  type ClusterMetrics
} from './cluster-manager.js';

export {
  ServiceDiscoveryManager,
  type ServiceInstance,
  type ServiceHealth,
  type ServiceHealthCheck,
  type ServiceQuery,
  type CoordinationPrimitive,
  type DistributedLock,
  type DistributedSemaphore,
  type DistributedBarrier,
  type DistributedQueue,
  type QueueItem,
  type LeaderElection,
  type ServiceEvent
} from './service-discovery.js';
