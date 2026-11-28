import { describe, expect, it } from 'vitest';
import {
  isProcessGroupAlive,
  killProcessGroup,
  spawnInProcessGroup,
} from '../src/index.js';

describe('@sheepdog/process-utils', () => {
  it('kills detached process group and destroys pipes even when grandchild holds stdout', async () => {
    // Spawn a child that forks a background grandchild sleeping with inherited stdout
    const { child, pgid } = spawnInProcessGroup(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process');
         spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'inherit' });
         process.stdout.write('ready\\n');
         setInterval(() => {}, 10000);`,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    await new Promise<void>((resolveReady) => {
      child.stdout?.once('data', () => resolveReady());
    });
    expect(isProcessGroupAlive(pgid)).toBe(true);

    const t0 = Date.now();
    await killProcessGroup(pgid, 200, child);
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(3000);
    expect(isProcessGroupAlive(pgid)).toBe(false);
    expect(child.stdout?.destroyed).toBe(true);
  });
});
