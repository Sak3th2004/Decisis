import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      'coverage/**',
      'docs/**',
      '.forge/**',
      '.claude/**',
      '.opencode/**',
      '.agents/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    // Product code must never depend on test doubles or dev tooling.
    files: ['src/**', 'static/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/tests/**', '**/tools/**'],
              message: 'Test doubles and tools are not allowed in product code.',
            },
          ],
        },
      ],
      'no-console': ['error', { allow: ['error'] }],
    },
  },
  {
    files: ['static/**'],
    languageOptions: { globals: { ...globals.browser } },
  },
);
