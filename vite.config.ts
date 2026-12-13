import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/** The SPA lives in web/ and builds to dist/web. Vitest uses the same config (tests in server/ and shared/). */
export default defineConfig({
  root: r('./web'),
  // One tsconfig for every file, vendor/ included: the submodule's own tsconfig
  // extends astro/tsconfigs/strict, which is not installed here.
  tsconfig: r('./tsconfig.web.json'),
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': r('./shared'),
      '@vendor': r('./vendor/blackhole/src'),
    },
  },
  build: {
    outDir: r('./dist/web'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      // The API server (npm run dev:server) on :8080. Host is kept, so CSRF same-origin checks pass.
      '/api': { target: 'http://localhost:8080', changeOrigin: false },
      '/setup': { target: 'http://localhost:8080', changeOrigin: false },
    },
  },
  test: {
    dir: r('.'),
    include: ['server/**/*.test.ts', 'shared/**/*.test.ts', 'web/src/**/*.test.ts', 'comments-api/src/**/*.test.ts'],
    environment: 'node',
  },
});
