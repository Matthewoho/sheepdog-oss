#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { parseManagedEnv } from '@sheepdog/client';
import { loadProfileSnapshotByDigest } from '@sheepdog/profile/loader';
import { SheepdogMcpServer } from '../server.js';

function readArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const envCtx = parseManagedEnv(process.env);

  const dataDir = readArg(argv, '--data-dir') ?? envCtx.dataDir;
  const partyId = readArg(argv, '--party') ?? envCtx.partyId;
  const tokenFile = readArg(argv, '--token-file') ?? envCtx.tokenFile;
  const boundSessionId = readArg(argv, '--session-id') ?? envCtx.sessionId;
  const boundDeliveryId = readArg(argv, '--delivery-id') ?? envCtx.deliveryId;
  const profileDigest = readArg(argv, '--profile-digest');

  if (dataDir === undefined || partyId === undefined || tokenFile === undefined) {
    process.stderr.write(
      'sd2-mcp requires --data-dir, --party, and --token-file (or SD2_* env vars)\n',
    );
    process.exit(1);
  }
  if (!existsSync(tokenFile)) {
    process.stderr.write(`sd2-mcp token file not found: ${tokenFile}\n`);
    process.exit(1);
  }

  const token = readFileSync(tokenFile, 'utf8').trim();
  const profile =
    profileDigest !== undefined ? loadProfileSnapshotByDigest(dataDir, profileDigest) ?? undefined : undefined;

  const server = new SheepdogMcpServer({
    dataDir,
    partyId,
    token,
    ...(boundSessionId !== undefined ? { boundSessionId } : {}),
    ...(boundDeliveryId !== undefined ? { boundDeliveryId } : {}),
    ...(profile !== undefined ? { profile } : {}),
  });

  const { done } = server.attachStdio(process.stdin, process.stdout);
  await done;
}

void main();
