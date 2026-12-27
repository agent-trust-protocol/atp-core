import { spawnSync } from 'child_process';
import { resolve } from 'path';
import { verifyServiceToken } from '../service-auth';

const SCRIPT = resolve(__dirname, '../../../../../scripts/mint-service-token.mjs');
const SECRET = 's'.repeat(32);
const mint = (secret: string, ...args: string[]) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ATP_SERVICE_TOKEN_SECRET: secret },
  });
const ARGS = ['--audience', 'atp:identity-service', '--subject', 'ops', '--scopes', 'identity:trust-level', '--ttl-minutes', '5'];

describe('scripts/mint-service-token.mjs', () => {
  it('mints a token the services accept, for that audience and scope only', () => {
    const token = mint(SECRET, ...ARGS).stdout.trim();
    const check = (audience: string, scope: string) =>
      verifyServiceToken(token, { jwtSecret: SECRET, audience, requiredScopes: [scope] }).ok;

    expect(check('atp:identity-service', 'identity:trust-level')).toBe(true);
    expect(check('atp:identity-service', 'identity:rotate-keys')).toBe(false);
    expect(check('atp:vc-service', 'identity:trust-level')).toBe(false);
  });

  it('refuses a short secret and a token without a lifetime', () => {
    expect(mint('short', ...ARGS).status).toBe(1);
    expect(mint(SECRET, ...ARGS.slice(0, -2)).status).toBe(1);
  });
});
