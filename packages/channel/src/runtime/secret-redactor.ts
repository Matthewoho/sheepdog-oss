const SECRET_PATTERNS: readonly RegExp[] = [
  /bot\d{5,}:[A-Za-z0-9_-]{16,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /xapp-[0-9]+-[A-Za-z0-9-]+/g,
  /cli_[a-f0-9]{12,}/gi,
  /Bearer\s+[A-Za-z0-9._-]{16,}/gi,
];

/**
 * Redacts registered platform secrets and known token URL/header shapes (e.g. Telegram bot URLs,
 * Slack xoxb/xapp tokens, Lark secrets, Bearer tokens) before writing logs or `outbox.last_error`.
 */
export class SecretRedactor {
  private readonly literals = new Set<string>();

  constructor(initialSecrets: readonly string[] = []) {
    for (const s of initialSecrets) {
      this.register(s);
    }
  }

  register(secret: string | undefined): void {
    if (secret !== undefined && secret.trim().length >= 6) {
      this.literals.add(secret);
    }
  }

  redact(input: string): string {
    let out = input;
    for (const secret of this.literals) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    for (const pat of SECRET_PATTERNS) {
      out = out.replace(pat, '[REDACTED]');
    }
    return out;
  }

  redactError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return this.redact(raw);
  }
}
