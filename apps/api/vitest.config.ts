import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            OWNER_EMAIL: 'owner@arrflix.test',
            DEV_USER_EMAIL: 'owner@arrflix.test',
            TMDB_API_KEY: 'test-tmdb-key',
            TORBOX_API_KEY: 'test-torbox-key',
          },
        },
      }),
    ],
  };
});
