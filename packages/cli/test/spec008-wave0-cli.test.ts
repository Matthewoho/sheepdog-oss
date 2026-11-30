import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getSheepdogMessages } from '@sheepdog/channel';
import { getGateMessages } from '@sheepdog/gate';
import {
  buildChannelsWorkerEnv,
  buildScrubbedDaemonEnv,
  getLarkEnvFilePath,
  loadCliConfig,
  parseChannelSecretEnvFile,
  runDoctor,
  runInit,
  writeCliConfig,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

describe('Spec 008 Wave 0 CLI: lark.env isolation, channels.lark config schema & sd2 doctor lark checks', () => {
  it('loads 0600 <configDir>/lark.env ONLY into sd2-channels env, validates extended channels.lark config, and reports lark_env_file + lark_cli_auth in sd2 doctor', async () => {
    const cfgDir = makeTempDir('sd2-larkenv-cfg-');
    const dataDir = makeTempDir('sd2-larkenv-data-');
    await runInit({ configDir: cfgDir, dataDir });

    const larkEnvPath = getLarkEnvFilePath(cfgDir);
    writeFileSync(
      larkEnvPath,
      '# lark credentials\nexport SHEEPDOG2_LARK_APP_ID="cli_testapp0000001"\nSHEEPDOG2_LARK_APP_SECRET=lark_secret_value_0001\nSHEEPDOG2_LARK_ENCRYPT_KEY=enc_key_0001\n',
      { encoding: 'utf8', mode: 0o600 },
    );
    chmodSync(larkEnvPath, 0o600);

    // 1. Valid 0600 lark.env loads into channels worker env without overriding explicit process env
    const merged = buildChannelsWorkerEnv(cfgDir, {
      PATH: '/usr/bin',
      SHEEPDOG2_LARK_APP_ID: 'cli_explicitoverride01',
    });
    expect(merged.SHEEPDOG2_LARK_APP_ID).toBe('cli_explicitoverride01');
    expect(merged.SHEEPDOG2_LARK_APP_SECRET).toBe('lark_secret_value_0001');
    expect(merged.SHEEPDOG2_LARK_ENCRYPT_KEY).toBe('enc_key_0001');

    // Daemon & orchestrator scrubbed env MUST NEVER retain Lark credentials!
    const scrubbed = buildScrubbedDaemonEnv(merged);
    expect(scrubbed.SHEEPDOG2_LARK_APP_ID).toBeUndefined();
    expect(scrubbed.SHEEPDOG2_LARK_APP_SECRET).toBeUndefined();
    expect(scrubbed.SHEEPDOG2_LARK_ENCRYPT_KEY).toBeUndefined();

    // 2. Extended channels.lark config round-trips cleanly through YAML write/load
    writeCliConfig(join(cfgDir, 'config.yaml'), {
      version: 1,
      ownerPartyId: 'owner',
      defaultOwnerNoticeChannelId: 'lark:oc_test_owner_dm_01',
      ownerRoutingMode: 'source_follows',
      web: { enabled: true, port: 0 },
      approvalChannels: ['web:control'],
      channels: {
        lark: {
          enabled: true,
          appIdRef: 'env:SHEEPDOG2_LARK_APP_ID',
          appSecretRef: 'env:SHEEPDOG2_LARK_APP_SECRET',
          encryptKeyRef: 'env:SHEEPDOG2_LARK_ENCRYPT_KEY',
          ownerOpenId: 'ou_test_owner_01',
          ownerBotDmChannelId: 'lark:oc_test_owner_dm_01',
          topicGroupChannelId: 'lark:oc_test_topic_hub_01',
          userTransport: 'lark-cli',
          larkCliBinary: 'lark-cli',
          inboundMode: 'user_poll_shadow',
          shadowOutbound: true,
          pollIntervalSeconds: 25,
          overlapSeconds: 180,
          ignoreMutedChats: true,
          replySuffix: '[Sheepdog Reply]',
          mediaMaxBytes: 20 * 1024 * 1024,
        },
      },
    });
    const loadedCfg = loadCliConfig(join(cfgDir, 'config.yaml'));
    expect(loadedCfg.channels.lark?.inboundMode).toBe('user_poll_shadow');
    expect(loadedCfg.channels.lark?.shadowOutbound).toBe(true);
    expect(loadedCfg.channels.lark?.pollIntervalSeconds).toBe(25);
    expect(loadedCfg.channels.lark?.overlapSeconds).toBe(180);
    expect(loadedCfg.channels.lark?.ignoreMutedChats).toBe(true);
    expect(loadedCfg.channels.lark?.mediaMaxBytes).toBe(20 * 1024 * 1024);

    // 3. sd2 doctor passes with valid 0600 lark.env + authenticated lark-cli probe and NEVER prints secrets
    const docOk = await runDoctor({
      configDir: cfgDir,
      dataDir,
      checkLarkCliAuth: (bin) => ({ ok: true, detail: `${bin} auth status verified` }),
    });
    expect(docOk.ok).toBe(true);
    const larkEnvCheck = docOk.checks.find((c) => c.name === 'lark_env_file');
    const larkCliCheck = docOk.checks.find((c) => c.name === 'lark_cli_auth');
    expect(larkEnvCheck?.ok).toBe(true);
    expect(larkEnvCheck?.detail).toContain('inboundMode=user_poll_shadow');
    expect(larkEnvCheck?.detail).toContain('shadowOutbound=true');
    expect(larkEnvCheck?.detail).not.toContain('cli_testapp0000001');
    expect(larkEnvCheck?.detail).not.toContain('lark_secret_value_0001');
    expect(larkCliCheck?.ok).toBe(true);

    // 4. Failing lark_cli_auth probe surfaces as failed check
    const docAuthFail = await runDoctor({
      configDir: cfgDir,
      dataDir,
      checkLarkCliAuth: (bin) => ({ ok: false, detail: `${bin} unauthenticated` }),
    });
    expect(docAuthFail.ok).toBe(false);
    expect(docAuthFail.checks.find((c) => c.name === 'lark_cli_auth')?.ok).toBe(false);

    // 5. Insecure mode (0644) lark.env MUST fail closed
    chmodSync(larkEnvPath, 0o644);
    expect(() => parseChannelSecretEnvFile(larkEnvPath)).toThrow(/expected 0600/);
    const docBadMode = await runDoctor({
      configDir: cfgDir,
      dataDir,
      checkLarkCliAuth: () => ({ ok: true, detail: 'ok' }),
    });
    expect(docBadMode.ok).toBe(false);
    expect(docBadMode.checks.find((c) => c.name === 'lark_env_file')?.ok).toBe(false);

    // 6. Disallowed key injection (NODE_OPTIONS) in lark.env MUST fail closed
    writeFileSync(larkEnvPath, 'NODE_OPTIONS=--inspect\n', { encoding: 'utf8', mode: 0o600 });
    chmodSync(larkEnvPath, 0o600);
    expect(() => parseChannelSecretEnvFile(larkEnvPath)).toThrow(/disallowed key 'NODE_OPTIONS'/);

    // 7. Symlink lark.env MUST fail closed
    rmSync(larkEnvPath);
    const targetPath = join(cfgDir, 'real-lark.env');
    writeFileSync(targetPath, 'SHEEPDOG2_LARK_APP_ID=cli_testapp0000001\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    symlinkSync(targetPath, larkEnvPath);
    expect(() => parseChannelSecretEnvFile(larkEnvPath)).toThrow(/regular non-symlink file/);
  });

  it('Goal 2: round-trips locale config (en / zh-CN) cleanly and keeps channel & gate i18n catalogs in exact parity', () => {
    const cfgDir = makeTempDir('sd2-locale-cfg-');
    const cfgPath = join(cfgDir, 'config.yaml');
    writeCliConfig(cfgPath, {
      version: 1,
      locale: 'zh-CN',
      ownerPartyId: 'owner',
      web: { enabled: true, port: 0 },
      approvalChannels: ['web:control'],
      channels: {},
    });
    const loadedZh = loadCliConfig(cfgPath);
    expect(loadedZh.locale).toBe('zh-CN');

    writeCliConfig(cfgPath, {
      version: 1,
      locale: 'en',
      ownerPartyId: 'owner',
      web: { enabled: true, port: 0 },
      approvalChannels: ['web:control'],
      channels: {},
    });
    const loadedEn = loadCliConfig(cfgPath);
    expect(loadedEn.locale).toBe('en');

    for (const loc of ['en', 'zh-CN'] as const) {
      const ch = getSheepdogMessages(loc);
      const gt = getGateMessages(loc);
      expect(gt.approvalTitleReply).toBe(ch.approvalTitleReply);
      expect(gt.approvalTitleAsk).toBe(ch.approvalTitleAsk);
      expect(gt.approvalTitleReport).toBe(ch.approvalTitleReport);
      expect(gt.approvalTitleOutbound('reply')).toBe(ch.approvalTitleOutbound('reply'));
      expect(gt.approvalTitleTool('shell')).toBe(ch.approvalTitleTool('shell'));
      expect(gt.askTitle).toBe(ch.askTitle);
      expect(gt.reportTitle).toBe(ch.reportTitle);
      expect(gt.btnApproveOnce).toBe(ch.btnApproveOnce);
      expect(gt.btnDeny).toBe(ch.btnDeny);
      expect(gt.btnStopItem).toBe(ch.btnStopItem);
      expect(gt.btnStop).toBe(ch.btnStop);
      expect(gt.approvedQueuedSummary('owner')).toBe(ch.approvedQueuedSummaryBy('owner'));
      expect(gt.approvedStatusLabel('owner')).toBe(ch.approvedSummaryBy('owner'));
      expect(gt.deniedSummary('owner')).toBe(ch.deniedSummaryBy('owner'));
      expect(gt.stoppedSummary('owner')).toBe(ch.stoppedSummaryBy('owner'));
      expect(gt.noticeMissingItemBinding).toBe(ch.noticeMissingItemBinding);
      expect(gt.noticeContentTruncated(2400)).toBe(ch.noticeContentTruncated(2400));
      expect(gt.approvedButBlockedSummary('test_reason')).toBe(
        ch.approvedButBlockedSummary('test_reason'),
      );
    }
  });
});
