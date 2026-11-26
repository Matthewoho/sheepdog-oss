#!/usr/bin/env node
import { runSd2Cli } from '../cli.js';

runSd2Cli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.stderr.write(`sd2 fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
