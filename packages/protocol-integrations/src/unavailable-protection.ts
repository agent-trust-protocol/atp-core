/**
 * AGP and ACP: protections that are not implemented.
 *
 * Both wrappers used to stand in for these with functions that protected nothing. "Encryption" used
 * a key derived from the agent's public DID, so anyone could decrypt. The "signature" was a hash
 * checked against that same public DID, so anyone could produce one for any agent. A configuration
 * that asks for one of these is refused at construction instead of being accepted and ignored.
 * See https://github.com/agent-trust-protocol/atp-core/issues/330
 */
export class ProtectionUnavailableError extends Error {
  constructor(protocol: string, settings: readonly string[]) {
    super(
      `${protocol}: ${settings.join(', ')} cannot be turned on: ${protocol} message signing, sender ` +
        'authentication and payload encryption are not implemented. Set to false only where unprotected messages are acceptable.',
    );
    this.name = 'ProtectionUnavailableError';
  }
}

/** Throws unless every named setting is exactly false: a missing setting is not consent. */
export function requireTurnedOff(protocol: string, settings: Readonly<Record<string, unknown>>): void {
  const on = Object.keys(settings).filter((name) => settings[name] !== false);
  if (on.length > 0) throw new ProtectionUnavailableError(protocol, on);
}
