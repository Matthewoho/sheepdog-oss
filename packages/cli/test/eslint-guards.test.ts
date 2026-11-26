import { resolve } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');

describe('ESLint flat-config architectural guards (P1-1 regression)', () => {
  it('enforces pure-core node:* bans, channel-plugin DAG isolation, and global ws isolation', async () => {
    const eslint = new ESLint({ cwd: REPO_ROOT });

    // Pure cores MUST reject node:fs AND global WebSocket AND ws
    for (const rel of [
      'packages/kernel/src/index.ts',
      'packages/policy/src/index.ts',
      'packages/channel/src/index.ts',
    ]) {
      const [res] = await eslint.lintText(
        "import { readFileSync } from 'node:fs';\nexport const x = readFileSync;\n",
        { filePath: resolve(REPO_ROOT, rel) },
      );
      const rules = (res?.messages ?? []).map((m) => m.ruleId);
      expect(rules, `${rel} must ban node:fs`).toContain('no-restricted-imports');

      const [wsRes] = await eslint.lintText(
        "import WebSocket from 'ws';\nexport const w = WebSocket;\n",
        { filePath: resolve(REPO_ROOT, rel) },
      );
      expect((wsRes?.messages ?? []).map((m) => m.ruleId), `${rel} must ban ws`).toContain(
        'no-restricted-imports',
      );
    }

    // Channel plugins (web, slack, telegram, lark) MUST reject @sheepdog/daemon, @sheepdog/kernel, AND ws
    for (const rel of [
      'packages/channel-web/src/index.ts',
      'packages/channel-slack/src/index.ts',
      'packages/channel-telegram/src/index.ts',
      'packages/channel-lark/src/index.ts',
    ]) {
      const [daemonRes] = await eslint.lintText(
        "import { startDaemon } from '@sheepdog/daemon';\nexport const s = startDaemon;\n",
        { filePath: resolve(REPO_ROOT, rel) },
      );
      expect((daemonRes?.messages ?? []).map((m) => m.ruleId), `${rel} must ban daemon`).toContain(
        'no-restricted-imports',
      );

      const [wsRes] = await eslint.lintText(
        "import WebSocket from 'ws';\nexport const w = WebSocket;\n",
        { filePath: resolve(REPO_ROOT, rel) },
      );
      expect((wsRes?.messages ?? []).map((m) => m.ruleId), `${rel} must ban ws`).toContain(
        'no-restricted-imports',
      );
    }

    // CLI MUST reject ws
    const [cliWsRes] = await eslint.lintText(
      "import WebSocket from 'ws';\nexport const w = WebSocket;\n",
      { filePath: resolve(REPO_ROOT, 'packages/cli/src/index.ts') },
    );
    expect((cliWsRes?.messages ?? []).map((m) => m.ruleId)).toContain('no-restricted-imports');
  });
});
