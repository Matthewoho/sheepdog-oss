import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/.turbo/**',
      '**/test/fixtures/**/*.mjs',
      'scripts/**/*.mjs',
    ],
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
    files: ['packages/**/*.ts'],
    ignores: ['packages/host-codex/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ws',
              message: "Only '@sheepdog/host-codex' is permitted to import 'ws' (Spec 005 §5.2 / Spec 006 §2.2).",
            },
          ],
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
          name: 'WebSocket',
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
              group: ['node:*', '@sheepdog/*', 'ws'],
              message: 'Kernel source must not import node:* modules, ws, or other workspace packages.',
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
            "MemberExpression[computed=true][object.property.name=/^(parties|items|obligations|grants|signals|deliveries)$/]",
          message:
            'Direct bracket indexing on ID tables is forbidden; use unified accessors from records.ts.',
        },
        {
          selector:
            "MemberExpression[computed=true][object.name=/^(parties|items|obligations|grants|signals|deliveries)$/]",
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
              group: ['@sheepdog/*', 'ws'],
              message: '@sheepdog/store must not depend on any @sheepdog/* workspace package or ws.',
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
              group: ['@sheepdog/*', 'ws'],
              message: '@sheepdog/client must not depend on any @sheepdog/* workspace package or ws.',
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
            {
              name: 'ws',
              message: "Only '@sheepdog/host-codex' is permitted to import 'ws' (Spec 005 §5.2).",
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
              group: ['@sheepdog/store*', '@sheepdog/daemon*', 'ws'],
              message: '@sheepdog/intake must not depend on store, daemon, or ws.',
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
  {
    files: [
      'packages/shell/src/**/*.ts',
      'packages/profile/src/**/*.ts',
      'packages/policy/src/**/*.ts',
      'packages/triage/src/**/*.ts',
      'packages/delivery/src/**/*.ts',
      'packages/channel/src/**/*.ts',
    ],
    ignores: [
      'packages/profile/src/loader/**/*.ts',
      'packages/delivery/src/runner/**/*.ts',
      'packages/channel/src/runtime/**/*.ts',
    ],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: 'Pure core package must not perform network I/O.',
        },
        {
          name: 'WebSocket',
          message: 'Pure core package must not perform network I/O.',
        },
        {
          name: 'setTimeout',
          message: 'Pure core package must not use timers.',
        },
        {
          name: 'setInterval',
          message: 'Pure core package must not use timers.',
        },
        {
          name: 'process',
          message: 'Pure core package must not access process.',
        },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'Date',
          property: 'now',
          message: 'Pure core package must not call Date.now; accept explicit timestamps.',
        },
        {
          object: 'Math',
          property: 'random',
          message: 'Pure core package must be deterministic and not call Math.random.',
        },
        {
          object: 'z',
          property: 'record',
          message: 'Use explicit schemas instead of z.record.',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date']",
          message: 'Pure core package must not construct Date.',
        },
      ],
    },
  },
  {
    files: ['packages/shell/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', '@sheepdog/*', 'zod', 'yaml', 'ws'],
              message: '@sheepdog/shell must be zero-dependency pure TypeScript.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/profile/src/**/*.ts'],
    ignores: ['packages/profile/src/loader/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                'yaml',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/client*',
                '@sheepdog/intake*',
                '@sheepdog/policy*',
                '@sheepdog/triage*',
                'ws',
              ],
              message: '@sheepdog/profile core must be pure (no node:*, yaml, ws, or runtime deps).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/profile/src/loader/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/client*',
                '@sheepdog/intake*',
                '@sheepdog/policy*',
                '@sheepdog/triage*',
                'ws',
              ],
              message: '@sheepdog/profile/loader must not depend on runtime, ws, or higher-layer packages.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/policy/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                'zod',
                'yaml',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/client*',
                '@sheepdog/intake*',
                '@sheepdog/triage*',
                'ws',
              ],
              message: '@sheepdog/policy must be pure and cannot depend on triage, node:*, zod, ws, or runtime packages.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/triage/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                'zod',
                'yaml',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/client*',
                '@sheepdog/intake*',
                '@sheepdog/shell*',
                '@sheepdog/policy*',
                'ws',
              ],
              message: '@sheepdog/triage must be pure and cannot depend on shell, policy, node:*, ws, or runtime packages.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/delivery/src/**/*.ts'],
    ignores: ['packages/delivery/src/runner/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                'zod',
                'yaml',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/client*',
                '@sheepdog/intake*',
                '@sheepdog/gate*',
                '@sheepdog/hooks*',
                '@sheepdog/mcp*',
                '@sheepdog/host-*',
                'ws',
              ],
              message: '@sheepdog/delivery pure root must not import node:*, zod, yaml, ws, or runtime packages.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/hooks/src/hot-path.ts', 'packages/hooks/src/bin/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['zod', 'yaml', '@sheepdog/*'],
              message: '@sheepdog/hooks hot path must not statically import zod, yaml, or any @sheepdog/* package.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/hooks/src/**/*.ts', 'packages/mcp/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/gate*',
                '@sheepdog/host-*',
                'ws',
              ],
              message: '@sheepdog/hooks and @sheepdog/mcp must not depend on store, daemon, gate, ws, or host plugins.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/host-*/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@sheepdog/client*',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/gate*',
                '@sheepdog/hooks*',
                '@sheepdog/mcp*',
              ],
              message: 'Host plugins must not depend on client, store, daemon, gate, hooks, or mcp.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/host-antigravity/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ws',
              message: "Only '@sheepdog/host-codex' is permitted to import 'ws' (Spec 005 §5.2).",
            },
          ],
          patterns: [
            {
              group: [
                '@sheepdog/client*',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/gate*',
                '@sheepdog/hooks*',
                '@sheepdog/mcp*',
              ],
              message: 'Host plugins must not depend on client, store, daemon, gate, hooks, or mcp.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/channel/src/**/*.ts'],
    ignores: ['packages/channel/src/runtime/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/client*',
                '@sheepdog/gate*',
                '@sheepdog/hooks*',
                '@sheepdog/mcp*',
                '@sheepdog/host-*',
                '@sheepdog/channel-*',
                '@sheepdog/cli',
                '@sheepdog/cli/*',
                'ws',
              ],
              message: '@sheepdog/channel pure root must not import node:*, ws, or runtime/plugin packages.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/channel/src/runtime/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/gate*',
                '@sheepdog/hooks*',
                '@sheepdog/mcp*',
                '@sheepdog/host-*',
                '@sheepdog/channel-*',
                '@sheepdog/cli',
                '@sheepdog/cli/*',
                'ws',
              ],
              message: '@sheepdog/channel/runtime must not depend on store, daemon, gate, host/channel plugins, cli, or ws.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/channel-*/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@sheepdog/kernel*',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/client*',
                '@sheepdog/gate*',
                '@sheepdog/hooks*',
                '@sheepdog/mcp*',
                '@sheepdog/host-*',
                '@sheepdog/cli',
                '@sheepdog/cli/*',
                'ws',
              ],
              message: 'Channel plugins must only depend on @sheepdog/channel (and optional intake types), never kernel/store/daemon/client/gate/cli/ws.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/process-utils/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@sheepdog/*', 'ws'],
              message: '@sheepdog/process-utils is a leaf utility package and must not depend on @sheepdog/* or ws.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/loops/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@sheepdog/kernel*',
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/client*',
                '@sheepdog/gate*',
                '@sheepdog/hooks*',
                '@sheepdog/mcp*',
                '@sheepdog/host-*',
                '@sheepdog/channel*',
                '@sheepdog/delivery*',
                '@sheepdog/triage*',
                '@sheepdog/policy*',
                '@sheepdog/profile*',
                '@sheepdog/orchestrator*',
                '@sheepdog/cli*',
                'ws',
              ],
              message: '@sheepdog/loops must remain domain-agnostic and only depend on @sheepdog/process-utils, zod, and node:* built-ins.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/orchestrator/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@sheepdog/store*',
                '@sheepdog/daemon*',
                '@sheepdog/gate*',
                '@sheepdog/channel-*',
                '@sheepdog/cli',
                '@sheepdog/cli/*',
                'ws',
              ],
              message: '@sheepdog/orchestrator must talk to sd2d via @sheepdog/client IPC and never import store, daemon, gate, channel plugins, cli, or ws.',
            },
          ],
        },
      ],
    },
  },
);
