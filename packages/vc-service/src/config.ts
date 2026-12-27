import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3002),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL must not be empty'),
  // Signs the service tokens for issue, revoke and schema writes on the
  // single-key /vc/* routes. Unset: those routes answer 503. Not the same
  // setting as ATP_VC_SERVICE_JWT_SECRET, which belongs to /vc/trust and may
  // only be set together with the rest of that configuration.
  ATP_VC_LEGACY_JWT_SECRET: z.string().min(32).optional(),
});

function loadConfig() {
  const result = envSchema.safeParse({
    ...process.env,
    // An empty value in a .env file means "not set".
    ATP_VC_LEGACY_JWT_SECRET: process.env.ATP_VC_LEGACY_JWT_SECRET || undefined,
  });

  if (!result.success) {
    const errors = result.error.issues
      .map(i => `  • ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    console.error(`\n[vc-service] Invalid environment configuration:\n${errors}\n`);
    process.exit(1);
  }

  return result.data;
}

export const config = loadConfig();
export type Config = typeof config;
