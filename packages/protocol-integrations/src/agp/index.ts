/**
 * Cisco Agent Gateway Protocol (AGP) Integration
 * EXPERIMENTAL. Attaches ATP headers and trust-level routing to AGP messages.
 * It does not prove the sender's identity (the adapter signs with this process's own key)
 * and it does not encrypt payloads: a configuration that asks for encryption is refused.
 */

export { AGPAdapter } from './adapter';
export { AGPSecurityWrapper } from './security-wrapper';
export { AGPGateway } from './gateway';
export * from './types';