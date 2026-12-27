import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  // Not 3005: that is the audit logger, and monitoring would then check itself in its place.
  ATP_MONITORING_PORT: z.coerce.number().int().positive().default(3010),
  // URLs to sibling ATP services (optional — monitoring degrades gracefully when absent)
  ATP_IDENTITY_URL: z.string().url().optional(),
  ATP_CREDENTIALS_URL: z.string().url().optional(),
  ATP_PERMISSIONS_URL: z.string().url().optional(),
  ATP_AUDIT_URL: z.string().url().optional(),
  ATP_GATEWAY_URL: z.string().url().optional(),
  // Token that may resolve alerts. Unset: that route answers 503.
  ATP_MONITORING_ADMIN_TOKEN: z.string().min(32).optional(),
  // Webhook for alert notifications (optional)
  // Compose passes an empty string when no webhook is configured; that means unset, not invalid.
  ATP_ALERT_WEBHOOK_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
});

function loadConfig() {
  const result = envSchema.safeParse({
    ...process.env,
    // An empty value in a .env file means "not set".
    ATP_MONITORING_ADMIN_TOKEN: process.env.ATP_MONITORING_ADMIN_TOKEN || undefined,
  });

  if (!result.success) {
    const errors = result.error.issues
      .map(i => `  • ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    console.error(`\n[monitoring-service] Invalid environment configuration:\n${errors}\n`);
    process.exit(1);
  }

  return result.data;
}

export const config = loadConfig();
export type Config = typeof config;
