import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', '**/.turbo/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    files: ['packages/*/src/**/*.ts'],
    rules: {
      '@typescript-eslint/consistent-type-assertions': [
        'error',
        { assertionStyle: 'never' },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'z',
          property: 'record',
          message: 'Use idMapSchema or plainDictSchema from records.ts instead of z.record.',
        },
      ],
    },
  },
  {
    files: ['packages/kernel/src/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: 'Kernel source must be pure and not perform network I/O.',
        },
        {
          name: 'setTimeout',
          message: 'Kernel source must be pure and not use timers.',
        },
        {
          name: 'setInterval',
          message: 'Kernel source must be pure and not use timers.',
        },
        {
          name: 'process',
          message: 'Kernel source must be pure and not access process.',
        },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'Date',
          property: 'now',
          message: 'Kernel source must be pure and not call Date.now.',
        },
        {
          object: 'Math',
          property: 'random',
          message: 'Kernel source must be deterministic and not call Math.random.',
        },
        {
          object: 'z',
          property: 'record',
          message: 'Use idMapSchema or plainDictSchema from records.ts instead of z.record.',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date']",
          message: 'Kernel source must be pure and not construct Date.',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', '@sheepdog/*'],
              message: 'Kernel source must not import node:* modules or other workspace packages.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/kernel/src/**/*.ts'],
    ignores: ['packages/kernel/src/records.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date']",
          message: 'Kernel source must be pure and not construct Date.',
        },
        {
          selector: "MemberExpression[property.name='buckets']",
          message: 'Direct access to IdMap buckets is forbidden outside records.ts.',
        },
        {
          selector:
            "MemberExpression[computed=true][object.property.name=/^(parties|items|obligations|grants|signals)$/]",
          message:
            'Direct bracket indexing on ID tables is forbidden; use unified accessors from records.ts.',
        },
        {
          selector:
            "MemberExpression[computed=true][object.name=/^(parties|items|obligations|grants|signals)$/]",
          message:
            'Direct bracket indexing on ID tables is forbidden; use unified accessors from records.ts.',
        },
        {
          selector: 'Property[computed=true]',
          message:
            'Computed property literals are forbidden outside records.ts to prevent prototype key bugs.',
        },
      ],
    },
  },
  {
    files: ['packages/store/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@sheepdog/*'],
              message: '@sheepdog/store must not depend on any @sheepdog/* workspace package.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/client/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@sheepdog/*'],
              message: '@sheepdog/client must not depend on any @sheepdog/* workspace package.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/daemon/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@sheepdog/client',
              message: '@sheepdog/daemon may only import @sheepdog/client/protocol, not the client runtime.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/intake/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@sheepdog/store*', '@sheepdog/daemon*'],
              message: '@sheepdog/intake must not depend on store or daemon.',
            },
          ],
          paths: [
            {
              name: '@sheepdog/kernel',
              importNames: [
                'decide',
                'evolve',
                'initialState',
                'itemProgress',
                'completionBasis',
                'isCompleted',
                'isSignalBodyAvailable',
                'getById',
                'hasId',
                'keysOf',
                'valuesOf',
                'getGrant',
                'getItem',
                'getObligation',
                'getObligationHolders',
                'getParty',
                'getSignal',
                'listGrants',
                'listItems',
                'listObligations',
                'listParties',
                'listSignalIds',
              ],
              message: '@sheepdog/intake may only use types and schemas from @sheepdog/kernel.',
            },
          ],
        },
      ],
    },
  },
);
