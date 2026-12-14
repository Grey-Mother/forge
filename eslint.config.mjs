import prettierRecommended from 'eslint-plugin-prettier/recommended';
import perfectionist from 'eslint-plugin-perfectionist';
import tseslint from 'typescript-eslint';
import js from '@eslint/js';

const lineLengthDesc = { type: 'line-length', order: 'desc' };

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  prettierRecommended,
  {
    languageOptions: {
      parserOptions: { project: ['./tsconfig.json', './tests/tsconfig.json'] },
    },
    rules: {
      // Type-aware. Catches a promise handed to an API that discards it, so the rejection becomes an
      // unhandledRejection and whatever the caller owned (an exit, a response) is stranded. Opt into
      // the single rule rather than `recommended-type-checked`, whose stricter `any`/`await` rules
      // would flag a pile of unrelated pre-existing code.
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Team standards, enforced on src only so test files keep their style.
    files: ['src/**/*.ts'],
    plugins: { perfectionist },
    rules: {
      // Rule 3. `as const` is not a cast, so 'never' still allows it.
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      '@typescript-eslint/explicit-function-return-type': ['error', { allowExpressions: true }],
      // Rule 15.
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      // Rule 1.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '^node:', message: 'Rule 1: import Node built-ins without `node:`.' },
          ],
        },
      ],
      'perfectionist/sort-imports': ['error', { ...lineLengthDesc, groups: [] }],
      'perfectionist/sort-named-imports': ['error', lineLengthDesc],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportDeclaration[specifiers.length>10]',
          message: 'Rule 1: an import of more than 10 names is a namespace import (import * as X).',
        },
        {
          selector: 'ReturnStatement > :matches(CallExpression, AwaitExpression)',
          message: 'Rule 4: return a name or a literal; put the result in a typed const first.',
        },
        {
          selector: 'IfStatement > AwaitExpression.test, IfStatement > .test AwaitExpression',
          message: 'Rule 4: no `await` inside a condition; put the result in a typed const first.',
        },
        {
          selector: 'LogicalExpression AwaitExpression',
          message: 'Rule 4: no `await` inside `&&` / `||`; put the result in a typed const first.',
        },
        {
          selector:
            'CallExpression > MemberExpression.callee > Identifier.property[name=/^(then|catch)$/]',
          message: 'Rule 13: use async/await, not `.then()` / `.catch()`.',
        },
      ],
      // Rule 11, warnings until functions are split.
      'max-lines-per-function': ['warn', { max: 32, skipBlankLines: true, skipComments: true }],
      complexity: ['warn', { max: 10, variant: 'modified' }],
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
);
