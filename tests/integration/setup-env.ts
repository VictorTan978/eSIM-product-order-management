import { testDatabaseUrl } from './test-env.js';

process.env.DATABASE_URL = testDatabaseUrl();
