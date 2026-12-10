import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Node-side tests in tests/. (Deno tests next to the Edge Functions run with
// `deno test`; see the "test:edge" script.)
export default defineConfig({
  test: {
    globals: true,
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/load/**', 'node_modules/**'],
    environment: 'node',
    setupFiles: ['tests/support/deno-shim.ts'],
  },
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, 'src') },
      // Deno-only type import used by Edge Functions; irrelevant under Node.
      { find: /^jsr:@supabase\/functions-js\/edge-runtime\.d\.ts$/, replacement: path.resolve(__dirname, 'tests/support/empty-module.ts') },
      // esm.sh CDN import of supabase-js maps to the npm package.
      { find: /^https:\/\/esm\.sh\/@supabase\/supabase-js@2.*$/, replacement: '@supabase/supabase-js' },
    ],
  },
});
