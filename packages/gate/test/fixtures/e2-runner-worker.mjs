#!/usr/bin/env node
// Real standalone DeliveryRunner child process for Spec 005 E2 crash-recovery test (P1-6):
// Connects to live sd2d, dispatches to real fake-agentapi (which writes USER_INPUT then hangs),
// signals `{"readyToKill":true}` once fake-agentapi has written to transcript_full.jsonl,
// and waits to be SIGKILLed mid-dispatch!
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SheepdogClient } from '../../../client/dist/index.js';
import { DeliveryRunner } from '../../../delivery/dist/runner/index.js';
import { AntigravityDesktopHost } from '../../../host-antigravity/dist/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENTAPI = resolve(HERE, '../../../host-antigravity/test/fixtures/fake-agentapi.mjs');

const argv = process.argv.slice(2);
function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

const dataDir = getFlag('--data-dir');
const tokenFile = getFlag('--token-file');
const appDataDir = getFlag('--app-data-dir');
const envCachePath = getFlag('--env-cache');
const lsAddress = getFlag('--ls-address');
const countFile = getFlag('--count-file');
const deliveryId = getFlag('--delivery-id') ?? 'del-e2';
const sessionRef = getFlag('--session-ref') ?? 'conv-e2';

if (!dataDir || !tokenFile || !appDataDir || !envCachePath || !lsAddress || !countFile) {
  process.stderr.write('Missing required arguments for e2-runner-worker\n');
  process.exit(2);
}

const token = readFileSync(tokenFile, 'utf8').trim();
const client = new SheepdogClient({ dataDir, token });

const host = new AntigravityDesktopHost({
  envCachePath,
  appDataDir,
  basePath: process.env.PATH ?? '/usr/bin:/bin',
  homeDir: dirname(appDataDir),
  timeoutMs: 30_000,
  extraArgs: ['--scenario', 'timeout_after_write', '--count-file', countFile],
  discoverEnv: () =>
    Promise.resolve({
      ANTIGRAVITY_AGENTAPI_EXE: FAKE_AGENTAPI,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'live-e2-token',
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    }),
});

const runner = new DeliveryRunner({
  client,
  dataDir,
  hosts: new Map([['antigravity-desktop', host]]),
});

// Start dispatch in flight (commits delivery.dispatch -> spawns real fake-agentapi -> hangs)
const dispatchPromise = runner.dispatchDelivery({
  hostKind: 'antigravity-desktop',
  hostSessionRef: sessionRef,
  promptInput: {
    deliveryId,
    targetParty: 'worker-a',
    itemId: 'item-1',
    priority: 'normal',
    receiptRequired: false,
    instruction: 'real subprocess crash recovery test',
    signals: [],
  },
});
dispatchPromise.catch(() => undefined);

const transcriptPath = join(appDataDir, 'brain', sessionRef, '.system_generated', 'logs', 'transcript_full.jsonl');
const marker = `[sd2:delivery=${deliveryId}]`;

const poll = setInterval(() => {
  if (existsSync(transcriptPath)) {
    const content = readFileSync(transcriptPath, 'utf8');
    if (content.includes(marker)) {
      clearInterval(poll);
      process.stdout.write(`${JSON.stringify({ readyToKill: true, pid: process.pid })}\n`);
    }
  }
}, 20);
