# Security Policy

## Security Model & Boundaries

`sheepdog` is a local-first governance runtime designed for a single human owner running AI agents on a personal workstation. Its security boundaries are explicit and intentionally narrow:

1. **Process-Level Secret Isolation**:
   - `sd2 up` supervises two separate child processes: `sd2d` (single-writer ledger & policy gate) and `sd2-channels` (external chat connectors & local Web UI).
   - `sd2d` starts with a scrubbed environment (`SLACK_*`, `TELEGRAM_*`, `LARK_*`, `FEISHU_*`, `SHEEPDOG2_SLACK_*`, `SHEEPDOG2_TELEGRAM_*`, `SHEEPDOG2_LARK_*`, `SHEEPDOG_CHANNEL_*` stripped).
   - `sd2-channels` receives only a least-privilege `system:channel` token over `stdin` (never CLI `argv`) and cannot read `ledger.db` or `outbox.db` directly.

2. **No Raw Secrets in Configuration**:
   - `config.yaml` strictly rejects raw platform tokens and enforces `env:VAR_NAME` references.
   - Config and data directories require `0700` permissions; `config.yaml` and `tokens.json` require `0600`.

3. **Loopback-Only, Zero-Cookie Web Workbench**:
   - `@sheepdog/channel-web` binds strictly to `127.0.0.1` (non-loopback hosts throw at startup).
   - Every HTTP request validates the `Host` header against DNS rebinding.
   - Strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; ...`), zero cookies, and one-time `#code` redemption into `sessionStorage` Bearer auth.

4. **Content-Bound Approvals & Worst-Case Authorization**:
   - Outbound approval tokens are bound to canonical payload hashes and audience snapshots (`pending_asks`).
   - Payloads longer than 500 characters omit the `Approve` button on external chat cards and require full-text review inside the local Web workbench.
   - `sd2 approve` is intentionally not implemented as a CLI subcommand so managed local agents cannot exploit a CLI approval deputy.

5. **Known Residual Risks (Honest Scope)**:
   - **Same-OS-User Compromise**: processes running as the same OS user without OS-level sandboxing can inspect user-owned files (`0600`) or trace sibling processes. Run untrusted agent workloads inside a container, VM, or separate OS account if you require hard OS isolation.
   - **Channel Worker Compromise**: `sd2-channels` holds platform bot tokens in memory to talk to Slack/Telegram/Lark APIs. While it cannot forge `system:admin` ledger writes, a compromised `sd2-channels` process could abuse its platform tokens directly against those external APIs.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories** ("Security" tab -> "Report a vulnerability") on this repository, including:
- Affected package(s) and commit SHA
- Concrete reproduction steps or proof-of-concept
- Expected vs. actual security invariant violated

We aim to acknowledge reports within 72 hours and provide a remediation timeline once reproduced.
