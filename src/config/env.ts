import { existsSync } from 'node:fs';
import { z } from 'zod';

if (existsSync('.env') && !process.env.VITEST) process.loadEnvFile('.env');

const Mode = z.enum(['fake', 'live']);

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().default(3000),
  PRICING_MARKUP: z.string().default('1.5'),
  PRICING_USD_TO_MYR: z.string().default('4.00'),
  WEBSITE_PSP_FEE_RATE: z.string().default('0.03'),

  PROVIDER_MODE: Mode.default('fake'),
  PROVIDER_BASE_URL: z.string().default('https://provider.example.com/openapi'),
  PROVIDER_ACCOUNT_ID: z.string().default('CHANNEL_001'),
  PROVIDER_SECRET: z.string().default('dev-provider-secret'),
  PROVIDER_WEBHOOK_SECRET: z.string().default('dev-provider-webhook-secret'),

  SHOPEE_MODE: Mode.default('fake'),
  SHOPEE_BASE_URL: z.string().default('https://partner.shopeemobile.com'),
  SHOPEE_PARTNER_ID: z.coerce.number().int().default(1000001),
  SHOPEE_PARTNER_KEY: z.string().default('dev-shopee-partner-key'),
  SHOPEE_SHOP_ID: z.coerce.number().int().default(2000001),
  SHOPEE_ACCESS_TOKEN: z.string().default('dev-shopee-access-token'),
  SHOPEE_PUSH_URL: z.string().default('http://localhost:3000/webhooks/shopee'),

  LAZADA_MODE: Mode.default('fake'),
  LAZADA_BASE_URL: z.string().default('https://api.lazada.com.my/rest'),
  LAZADA_APP_KEY: z.string().default('100001'),
  LAZADA_APP_SECRET: z.string().default('dev-lazada-app-secret'),
  LAZADA_ACCESS_TOKEN: z.string().default('dev-lazada-access-token'),

  ADMIN_API_KEY: z.string().default('dev-admin-key'),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(overrides: Record<string, string | undefined> = {}): Env {
  return EnvSchema.parse({ ...process.env, ...overrides });
}
