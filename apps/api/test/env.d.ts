/// <reference types="@cloudflare/vitest-plugin/types" />
import type { D1Migration } from '@cloudflare/vitest-plugin';

declare module 'cloudflare:workers' {
  interface Env {
    TEST_MIGRATIONS: D1Migration[];
    DEV_USER_EMAIL?: string;
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUD?: string;
  }
}
