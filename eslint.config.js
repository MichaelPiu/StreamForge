import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '.data/**', 'tests/browser/.harness-dist/**', 'tests/browser/.results/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { console: 'readonly', process: 'readonly', URL: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', performance: 'readonly', WebSocket: 'readonly', fetch: 'readonly', window: 'readonly', document: 'readonly', localStorage: 'readonly', navigator: 'readonly', Buffer: 'readonly', AbortController: 'readonly', structuredClone: 'readonly', crypto: 'readonly' } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-restricted-syntax': ['error', { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'Vietato: usa testo semplice (vedi SECURITY_PLAN §3).' }],
    },
  },
  {
    // Banco di prova dei test nel browser (M5): codice che gira in Chromium.
    files: ['tests/browser/harness/**/*.ts'],
    languageOptions: { globals: { addEventListener: 'readonly', requestAnimationFrame: 'readonly' } },
  },
  {
    // Confini modulari: il Core non può dipendere da moduli o integrazioni concrete.
    files: ['apps/server/src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ group: ['**/modules/**', '**/integrations/**', '**/api/**'], message: 'Il Core non deve importare moduli, integrazioni o API (DECISIONS ADR-002, ADR-018).' }] }],
    },
  },
);
