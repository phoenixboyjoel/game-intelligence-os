// Flat ESLint config (ESLint 9). Replaces the deprecated .eslintrc.cjs. Type-UNAWARE on purpose:
// `tsc --strict` already enforces types across the workspace (pnpm typecheck), so ESLint focuses on
// correctness/style rules that the compiler doesn't cover, with no parserOptions.project cost.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/target/**',
      '**/.gios-object-store/**',
      'apps/desktop/src-tauri/**', // Rust crate
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Node build/config scripts (esbuild bundler, eslint/vite configs) run under Node, not the
    // browser — give them Node globals so `console`/`process` aren't flagged as undefined.
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // tsc owns type-strictness; keep ESLint's overlap pragmatic.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // The React app additionally gets browser globals + hooks/refresh rules.
    files: ['apps/desktop/src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks, 'react-refresh': reactRefresh },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },
);
