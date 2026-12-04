/**
 * CLI: mint a service token for the hybrid trust endpoints.
 *
 *   ATP_VC_SERVICE_JWT_SECRET=... node dist/cli/mint-trust-token.js \
 *     --subject atp-studio-staging --scopes trust:verify --ttl-days 30
 *
 * The secret is read from the environment, never from an argument, so it does
 * not land in shell history or a process listing. The token is printed alone
 * on stdout.
 */
import { mintTrustServiceToken, type TrustScope } from '../services/trust-service-token.js';

function argument(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

try {
  const subject = argument('subject');
  const scopes = argument('scopes');
  const ttlDays = Number(argument('ttl-days'));
  if (!subject || !scopes || !Number.isFinite(ttlDays) || ttlDays <= 0) {
    throw new Error('usage: --subject <name> --scopes <trust:verify[,trust:issue,trust:revoke]> --ttl-days <n>');
  }
  const token = mintTrustServiceToken({
    secret: process.env.ATP_VC_SERVICE_JWT_SECRET ?? '',
    subject,
    scopes: scopes.split(',').map((scope) => scope.trim()) as TrustScope[],
    ttlSeconds: Math.round(ttlDays * 24 * 60 * 60),
  });
  process.stdout.write(`${token}\n`);
} catch (error) {
  process.stderr.write(`mint-trust-token: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
