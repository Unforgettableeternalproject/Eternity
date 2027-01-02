import { defineConfig } from 'vitest/config';
import {
  cloudflareTest,
  readD1Migrations,
} from '@cloudflare/vitest-pool-workers';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Content API Worker 測試設定
 *
 * 使用 cloudflareTest plugin 在 Workers runtime 內執行測試。
 * D1 migrations 在 Node.js 層讀取後傳入 miniflare。
 */
export default defineConfig(async () => {
  const migrationsPath = path.join(__dirname, 'migrations');
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.test.toml' },
        miniflare: {
          bindings: {
            JWT_SECRET: 'test-jwt-secret',
            ALLOWED_ORIGINS: 'http://localhost:4321',
            UEP_SITE_URL: 'https://site.example.com',
            API_PUBLIC_URL: 'https://mail-api.example.com',
            RESEND_WEBHOOK_SECRET:
              'whsec_ZXRlcm5pdHktdGVzdC13ZWJob29rLXNpZ25pbmcta2V5',
            TEST_MIGRATIONS: JSON.stringify(migrations),
            // T-10.5：啟用 test env 專屬路由（/api/test/reset）
            // 所有 Worker 測試均在 test env 下執行，符合測試目的
            ETERNITY_TEST_ENV: 'true',
          },
        },
      }),
    ],
    test: {
      name: 'content-api',
      include: ['src/**/*.{test,spec}.ts'],
      setupFiles: ['./vitest.setup.ts'],
      // 與其他套件的測試接連執行時 I/O 飽和，單項測試會撞破預設的 5 秒上限；
      // 理由同 apps/uep/vitest.config.ts 的 testTimeout
      testTimeout: 20_000,
      hookTimeout: 20_000,
    },
  };
});
