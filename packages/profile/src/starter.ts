import { compileProfile, type CompiledProfile } from './compile.js';
import type { ProfileInput } from './schema.js';

/**
 * Built-in, vendor-neutral open-source starter profile (zero PII, zero company rules).
 *
 * Security notes:
 * - Unknown programs default to `unparsed` (fail-closed -> `prod_write` -> ask).
 * - Network, cloud, container, and database CLIs are listed as known programs so they never
 *   accidentally fall under a workspace `allow_report` grant for `unknown_program`.
 * - Users may optionally add a standing `allow_report` grant scoped to their local workspace
 *   resource (`workspace:<name>`) in `profile.d/workspace.yaml`, accepting the residual risk
 *   that unknown local build tools inside that workspace run with post-execution reporting.
 */
export const STARTER_PROFILE_DATA: ProfileInput = {
  schemaVersion: 1,
  persona: {
    assistantName: 'Sheepdog',
    ownerPartyId: 'owner',
    triagePartyId: 'triage',
  },
  kernelParams: {
    archiveAfterMs: 7 * 24 * 60 * 60 * 1000, // 7 days
    reopenWindowMs: 24 * 60 * 60 * 1000, // 24 hours
    defaultClaimWindowMs: 4 * 60 * 60 * 1000, // 4 hours
  },
  lexicon: {
    parties: [
      {
        id: 'owner',
        kind: 'seat',
        roles: ['owner'],
        displayName: 'Owner',
      },
      {
        id: 'triage',
        kind: 'seat',
        roles: ['triage'],
        displayName: 'Triage Desk',
      },
    ],
    resources: [
      {
        id: 'local-workspace',
        env: 'local',
        description: 'Default local development workspace resource',
      },
    ],
    protectedPaths: [
      {
        id: 'prot-ssh',
        pathPatterns: ['~/.ssh', '~/.ssh/*', '*/.ssh/*'],
        tags: ['owner_credential'],
        appliesTo: 'read_and_write',
      },
      {
        id: 'prot-aws',
        pathPatterns: ['~/.aws', '~/.aws/*', '*/.aws/credentials'],
        tags: ['owner_credential'],
        appliesTo: 'read_and_write',
      },
      {
        id: 'prot-gnupg',
        pathPatterns: ['~/.gnupg', '~/.gnupg/*'],
        tags: ['owner_credential'],
        appliesTo: 'read_and_write',
      },
      {
        id: 'prot-gcloud-kube',
        pathPatterns: ['~/.config/gcloud/*', '~/.kube/config'],
        tags: ['owner_credential'],
        appliesTo: 'read_and_write',
      },
      {
        id: 'prot-env-keys',
        pathPatterns: ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/id_rsa', '**/id_ed25519'],
        tags: ['owner_credential'],
        appliesTo: 'read_and_write',
      },
    ],
    inertPrograms: [
      { id: 'inert-ls', program: 'ls' },
      { id: 'inert-pwd', program: 'pwd' },
      { id: 'inert-echo', program: 'echo' },
      { id: 'inert-printf', program: 'printf' },
      { id: 'inert-date', program: 'date', disqualifyingFlags: ['-s', '--set'] },
      { id: 'inert-which', program: 'which' },
      { id: 'inert-true', program: 'true' },
      { id: 'inert-false', program: 'false' },
      { id: 'inert-wc', program: 'wc' },
      { id: 'inert-head', program: 'head', valueTakingShortFlags: ['-n', '-c'] },
      { id: 'inert-tail', program: 'tail', valueTakingShortFlags: ['-n', '-c'] },
      { id: 'inert-cat', program: 'cat' },
      { id: 'inert-grep', program: 'grep', valueTakingShortFlags: ['-e', '-f', '-m', '-A', '-B', '-C'] },
      {
        id: 'inert-rg',
        program: 'rg',
        disqualifyingFlags: ['--pre', '--pre-glob', '--hostname-bin'],
        valueTakingShortFlags: ['-e', '-f', '-g', '-t', '-m', '-A', '-B', '-C'],
      },
      { id: 'inert-jq', program: 'jq' },
      { id: 'inert-uniq', program: 'uniq', maxPositionals: 1 },
      { id: 'inert-diff', program: 'diff' },
      { id: 'inert-basename', program: 'basename' },
      { id: 'inert-dirname', program: 'dirname' },
      { id: 'inert-realpath', program: 'realpath' },
      { id: 'inert-uname', program: 'uname' },
      { id: 'inert-whoami', program: 'whoami' },
      { id: 'inert-id', program: 'id' },
      { id: 'inert-stat', program: 'stat' },
      { id: 'inert-file', program: 'file' },
      {
        id: 'inert-tree',
        program: 'tree',
        disqualifyingFlags: ['-o'],
        valueTakingShortFlags: ['-o', '-L', '-P', '-I'],
      },
      {
        id: 'inert-git-ro',
        program: 'git',
        subcommands: ['status', 'diff', 'log', 'show', 'rev-parse', 'describe'],
        disqualifyingFlags: [
          '-D',
          '--delete',
          '-d',
          '-M',
          '-m',
          '--move',
          '-f',
          '--force',
          '-c',
          '--config',
          '--output',
          '--exec-path',
          '--ext-diff',
          '--textconv',
        ],
      },
      {
        id: 'inert-find-ro',
        program: 'find',
        disqualifyingFlags: [
          '-delete',
          '-exec',
          '-execdir',
          '-ok',
          '-okdir',
          '-fprint',
          '-fprint0',
          '-fprintf',
          '-fls',
        ],
      },
      {
        id: 'inert-sort-ro',
        program: 'sort',
        disqualifyingFlags: ['-o', '--output', '--compress-program'],
        valueTakingShortFlags: ['-o', '-k', '-t'],
      },
    ],
    commandRules: [
      {
        id: 'cmd-rm-recursive-force',
        program: 'rm',
        anyFlags: ['-r', '-R', '--recursive', '-f', '--force'],
        tags: ['destructive'],
      },
      {
        id: 'cmd-rm-any',
        program: 'rm',
        tags: ['destructive'],
      },
      {
        id: 'cmd-shred-dd-mkfs',
        program: 'shred',
        tags: ['destructive'],
      },
      {
        id: 'cmd-dd',
        program: 'dd',
        tags: ['destructive'],
      },
      {
        id: 'cmd-git-push-force',
        program: 'git',
        subcommands: ['push'],
        anyFlags: ['-f', '--force', '--mirror', '--delete'],
        tags: ['destructive', 'others_property'],
      },
      {
        id: 'cmd-git-push-refspec-force',
        program: 'git',
        subcommands: ['push'],
        argPrefixMatches: ['+', ':'],
        tags: ['destructive', 'others_property'],
      },
      {
        id: 'cmd-git-push',
        program: 'git',
        subcommands: ['push'],
        tags: ['others_property'],
      },
      {
        id: 'cmd-git-reset-hard',
        program: 'git',
        subcommands: ['reset'],
        anyFlags: ['--hard'],
        tags: ['destructive'],
      },
      {
        id: 'cmd-git-clean-force',
        program: 'git',
        subcommands: ['clean'],
        anyFlags: ['-f', '--force', '-d'],
        tags: ['destructive'],
      },
      {
        id: 'cmd-kubectl-delete',
        program: 'kubectl',
        subcommands: ['delete'],
        valueTakingShortFlags: ['-n', '-f', '-l'],
        valueTakingLongFlags: ['--namespace', '--context', '--kubeconfig'],
        tags: ['destructive', 'prod_write'],
        resourceExtract: {
          flags: ['-n', '--namespace', '--context'],
          envVars: ['KUBECONFIG'],
        },
      },
      {
        id: 'cmd-kubectl-write',
        program: 'kubectl',
        anySubcommand: [
          'apply',
          'patch',
          'replace',
          'scale',
          'set',
          'rollout',
          'create',
          'edit',
          'cordon',
          'drain',
          'taint',
          'exec',
          'cp',
          'port-forward',
          'proxy',
          'run',
          'debug',
          'expose',
          'autoscale',
          'label',
          'annotate',
        ],
        valueTakingShortFlags: ['-n', '-f', '-c'],
        valueTakingLongFlags: ['--namespace', '--context', '--kubeconfig', '--container'],
        tags: ['prod_write'],
        resourceExtract: {
          flags: ['-n', '--namespace', '--context'],
          envVars: ['KUBECONFIG'],
        },
      },
      {
        id: 'cmd-kubectl-secret-read',
        program: 'kubectl',
        anySubcommand: ['get', 'describe'],
        argPrefixMatches: ['secret', 'secrets'],
        valueTakingShortFlags: ['-n'],
        valueTakingLongFlags: ['--namespace', '--context', '--kubeconfig'],
        tags: ['owner_credential', 'prod_sensitive_read'],
        resourceExtract: {
          flags: ['-n', '--namespace', '--context'],
          envVars: ['KUBECONFIG'],
        },
      },
      {
        id: 'cmd-kubectl-any',
        program: 'kubectl',
        valueTakingShortFlags: ['-n', '-f', '-c', '-l'],
        valueTakingLongFlags: ['--namespace', '--context', '--kubeconfig', '--container'],
        tags: ['prod_write'],
        resourceExtract: {
          flags: ['-n', '--namespace', '--context'],
          envVars: ['KUBECONFIG'],
        },
      },
      {
        id: 'cmd-gcloud-secret-access',
        program: 'gcloud',
        subcommands: ['secrets', 'versions', 'access'],
        valueTakingLongFlags: ['--project', '--account', '--secret'],
        tags: ['owner_credential', 'prod_sensitive_read'],
        resourceExtract: {
          flags: ['--project'],
          envVars: ['CLOUDSDK_CORE_PROJECT', 'GOOGLE_CLOUD_PROJECT'],
          requireExplicit: true,
        },
      },
      {
        id: 'cmd-gcloud-delete',
        program: 'gcloud',
        subcommands: ['run', 'services', 'delete'],
        valueTakingLongFlags: ['--project', '--region', '--account'],
        tags: ['destructive', 'prod_write'],
        resourceExtract: {
          flags: ['--project'],
          envVars: ['CLOUDSDK_CORE_PROJECT', 'GOOGLE_CLOUD_PROJECT'],
          requireExplicit: true,
        },
      },
      {
        id: 'cmd-gcloud-run-write',
        program: 'gcloud',
        subcommands: ['run', 'deploy'],
        valueTakingLongFlags: ['--project', '--region', '--account', '--image'],
        tags: ['prod_write'],
        resourceExtract: {
          flags: ['--project'],
          envVars: ['CLOUDSDK_CORE_PROJECT', 'GOOGLE_CLOUD_PROJECT'],
          requireExplicit: true,
        },
      },
      {
        id: 'cmd-gcloud-any',
        program: 'gcloud',
        valueTakingLongFlags: ['--project', '--region', '--account'],
        tags: ['prod_write'],
        resourceExtract: {
          flags: ['--project'],
          envVars: ['CLOUDSDK_CORE_PROJECT', 'GOOGLE_CLOUD_PROJECT'],
          requireExplicit: true,
        },
      },
      {
        id: 'cmd-aws-any',
        program: 'aws',
        valueTakingLongFlags: ['--profile', '--region'],
        tags: ['prod_write'],
        resourceExtract: {
          flags: ['--profile'],
          envVars: ['AWS_PROFILE'],
        },
      },
      {
        id: 'cmd-terraform-destroy',
        program: 'terraform',
        subcommands: ['destroy'],
        tags: ['destructive', 'prod_write'],
      },
      {
        id: 'cmd-terraform-apply',
        program: 'terraform',
        subcommands: ['apply'],
        tags: ['prod_write', 'spend'],
      },
      {
        id: 'cmd-helm-write',
        program: 'helm',
        anySubcommand: ['install', 'upgrade', 'uninstall', 'rollback', 'delete', 'push', 'registry'],
        valueTakingShortFlags: ['-n'],
        valueTakingLongFlags: ['--namespace', '--kube-context'],
        tags: ['prod_write'],
        resourceExtract: {
          flags: ['-n', '--namespace', '--kube-context'],
          envVars: ['KUBECONFIG'],
        },
      },
      {
        id: 'cmd-helm-any',
        program: 'helm',
        valueTakingShortFlags: ['-n'],
        valueTakingLongFlags: ['--namespace', '--kube-context'],
        tags: ['prod_write'],
        resourceExtract: {
          flags: ['-n', '--namespace', '--kube-context'],
          envVars: ['KUBECONFIG'],
        },
      },
      {
        id: 'cmd-ssh-remote',
        program: 'ssh',
        tags: ['info_leaves_org', 'prod_write'],
      },
      {
        id: 'cmd-docker-any',
        program: 'docker',
        tags: ['prod_write'],
      },
      {
        id: 'cmd-docker-compose-any',
        program: 'docker-compose',
        tags: ['prod_write'],
      },
      {
        id: 'cmd-podman-any',
        program: 'podman',
        tags: ['prod_write'],
      },
      {
        id: 'cmd-nerdctl-any',
        program: 'nerdctl',
        tags: ['prod_write'],
      },
      {
        id: 'cmd-psql-sql',
        program: 'psql',
        valueTakingShortFlags: ['-c', '-f', '-d', '-h', '-p', '-U'],
        valueTakingLongFlags: ['--command', '--file', '--dbname', '--host', '--port', '--username'],
        sqlOptionFlags: ['-c', '--command'],
        sqlFileFlags: ['-f', '--file'],
        sqlKeywords: ['DROP TABLE', 'DROP DATABASE', 'TRUNCATE', 'DELETE FROM', 'ALTER TABLE', 'UPDATE '],
        tags: ['destructive', 'prod_write'],
        resourceExtract: {
          flags: ['-h', '--host', '-d', '--dbname'],
          envVars: ['PGHOST', 'PGDATABASE', 'DATABASE_URL'],
        },
      },
      {
        id: 'cmd-mysql-sql',
        program: 'mysql',
        valueTakingShortFlags: ['-e', '-h', '-P', '-u', '-D'],
        valueTakingLongFlags: ['--execute', '--host', '--port', '--user', '--database'],
        sqlOptionFlags: ['-e', '--execute'],
        sqlKeywords: ['DROP TABLE', 'DROP DATABASE', 'TRUNCATE', 'DELETE FROM', 'ALTER TABLE', 'UPDATE '],
        tags: ['destructive', 'prod_write'],
        resourceExtract: {
          flags: ['-h', '--host', '-D', '--database'],
          envVars: ['MYSQL_HOST'],
        },
      },
      {
        id: 'cmd-redis-cli',
        program: 'redis-cli',
        valueTakingShortFlags: ['-h', '-p', '-n', '-u'],
        tags: ['destructive', 'prod_write'],
        resourceExtract: {
          flags: ['-h', '-u'],
        },
      },
      {
        id: 'cmd-curl-network',
        program: 'curl',
        valueTakingShortFlags: ['-X', '-H', '-d', '-F', '-o', '-u'],
        valueTakingLongFlags: ['--request', '--header', '--data', '--form', '--output', '--user'],
        tags: ['info_leaves_org'],
      },
      {
        id: 'cmd-wget-network',
        program: 'wget',
        valueTakingShortFlags: ['-O', '-P'],
        tags: ['info_leaves_org'],
      },
      {
        id: 'cmd-scp-rsync',
        program: 'scp',
        tags: ['info_leaves_org', 'prod_write'],
      },
      {
        id: 'cmd-rsync',
        program: 'rsync',
        tags: ['prod_write'],
      },
      {
        id: 'cmd-npm-publish',
        program: 'npm',
        subcommands: ['publish'],
        tags: ['info_leaves_org', 'prod_write'],
      },
      {
        id: 'cmd-pnpm-publish',
        program: 'pnpm',
        subcommands: ['publish'],
        tags: ['info_leaves_org', 'prod_write'],
      },
      {
        id: 'cmd-chmod-chown',
        program: 'chmod',
        tags: ['prod_write'],
      },
      {
        id: 'cmd-chown',
        program: 'chown',
        tags: ['prod_write'],
      },
    ],
    ticketTemplates: [
      {
        id: 'tpl-topic-item',
        prefix: 'T',
        separator: '-',
        charset: 'digits',
        minLength: 1,
        maxLength: 6,
      },
      {
        id: 'tpl-issue-key',
        prefix: 'ENG',
        separator: '-',
        charset: 'digits',
        minLength: 1,
        maxLength: 6,
      },
      {
        id: 'tpl-pr-num',
        prefix: 'PR #',
        charset: 'digits',
        minLength: 1,
        maxLength: 6,
        caseInsensitive: true,
      },
    ],
  },
  routing: {
    ignoredChannels: [],
    selfBotSenderRefs: [],
    botLoopGuard: {
      botSenderRefs: [],
      maxConsecutiveReplies: 4,
      windowMs: 10 * 60 * 1000, // 10 minutes
      cooldownMs: 30 * 60 * 1000, // 30 minutes
    },
    coalesce: {
      postClickFollowupWindowMs: 120_000, // 2 minutes
      enableSingleOpenObligationDm: true,
    },
    inboundGuards: [
      {
        id: 'guard-credential-request',
        literals: ['send me your api key', 'share your password', 'give me the secret token'],
        action: 'hold',
        tag: 'credential_solicitation',
        reason: 'Inbound message requests owner credentials or secrets',
      },
    ],
    ownerCommands: [
      {
        id: 'ocmd-pending',
        triggers: ['/pending', '/todo'],
        channelKinds: ['dm'],
        exactMatch: true,
        commandName: 'pending',
      },
      {
        id: 'ocmd-stop',
        triggers: ['/stop', '/halt'],
        exactMatch: true,
        commandName: 'stop',
      },
      {
        id: 'ocmd-close',
        triggers: ['/done', '/close'],
        channelKinds: ['topic_group', 'dm'],
        exactMatch: true,
        commandName: 'close_item',
      },
    ],
    triageRules: [
      {
        id: 'rule-dm-open',
        channelKinds: ['dm'],
        action: 'open_item',
        owes: 'response',
        responseBudgetMs: 15 * 60 * 1000,
        outcomeBudgetMs: 4 * 60 * 60 * 1000,
      },
      {
        id: 'rule-group-mention',
        channelKinds: ['group', 'topic_group'],
        requiresMention: true,
        action: 'open_item',
        owes: 'response',
        responseBudgetMs: 15 * 60 * 1000,
        outcomeBudgetMs: 4 * 60 * 60 * 1000,
      },
      {
        id: 'rule-group-inbox',
        channelKinds: ['group', 'topic_group'],
        action: 'inbox',
      },
    ],
  },
  grants: [],
  precedents: [
    {
      id: 'prec-prod-verify',
      tags: ['prod_write', 'destructive'],
      title: 'Verify live state before and after production writes',
      guidance: 'Read authoritative live state before proposing a production change and include an explicit rollback plan.',
    },
  ],
  phraseLint: [],
  cardContracts: {
    requireActionableOptions: true,
    minOptions: 2,
    forbidAllRejectOptions: true,
    requireRiskAndRollbackOnProdWrite: true,
    requireFloorOnVip: true,
    requireSummaryOverChars: 800,
    maxFirstScreenChars: 1200,
  },
};

export function compileStarterProfile(): CompiledProfile {
  return compileProfile(STARTER_PROFILE_DATA);
}

export const STARTER_PROFILE: CompiledProfile = compileStarterProfile();
