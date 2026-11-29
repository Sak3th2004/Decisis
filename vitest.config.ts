import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: [
        'src/capture/**',
        'src/retrieval/**',
        'src/guard/**',
        'src/domain/**',
        'src/intelligence/**',
        'src/platform/**',
      ],
      // thin Forge adapters are exercised on the dev site, not in unit tests
      exclude: ['src/intelligence/llm.ts'],
      thresholds: { lines: 80 },
    },
  },
});
