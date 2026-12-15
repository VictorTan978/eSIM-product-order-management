import { existsSync } from 'node:fs';

/** The integration tests use their own Postgres schema ("test"), never the dev data. */
export function testDatabaseUrl(): string {
  if (!process.env.TEST_DATABASE_URL && existsSync('.env')) process.loadEnvFile('.env');
  return process.env.TEST_DATABASE_URL ?? 'postgresql://esim:esim@localhost:5433/esim?schema=test';
}

export const FAKE_MODES = { PROVIDER_MODE: 'fake', SHOPEE_MODE: 'fake', LAZADA_MODE: 'fake' } as const;
