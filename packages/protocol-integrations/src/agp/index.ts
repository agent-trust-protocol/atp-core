/**
 * Cisco Agent Gateway Protocol (AGP) Integration
 * Wraps AGP messages with ATP identity and signature checks.
 * It does not encrypt payloads: the wrapper refuses a configuration that asks for encryption.
 */

export { AGPAdapter } from './adapter';
export { AGPSecurityWrapper } from './security-wrapper';
export { AGPGateway } from './gateway';
export * from './types';