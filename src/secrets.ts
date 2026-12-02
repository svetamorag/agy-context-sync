export interface SecretFinding {
  kind: string;
  line: number;
  masked: string;
}

export interface DangerousCommandFinding {
  command: string;
  line: number;
  snippet: string;
}

interface SecretRule {
  kind: string;
  regex: RegExp;
  allowPlaceholder?: boolean;
}

const SECRET_RULES: SecretRule[] = [
  { kind: "Private Key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: "AWS Access Key ID", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "GitHub Token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g },
  { kind: "GitHub Fine-Grained PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { kind: "Slack Token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "Google API Key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "Stripe Live Secret Key", regex: /\bsk_live_[0-9A-Za-z]{20,}\b/g },
  { kind: "OpenAI/Anthropic API Key", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/g },
  {
    kind: "Bearer Token",
    regex: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}={0,2}\b/g,
    allowPlaceholder: true,
  },
  {
    kind: "Hardcoded Credential Assignment",
    regex:
      /\b(?:api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|client[_-]?secret|db[_-]?password|password|secret[_-]?key)\s*[:=]\s*["']([^"'\s]{12,})["']/gi,
    allowPlaceholder: true,
  },
];

const PLACEHOLDER_TOKENS = [
  "example",
  "placeholder",
  "changeme",
  "your_",
  "your-",
  "<your",
  "xxx",
  "dummy",
  "fake",
  "test_",
  "redacted",
  "****",
];

function looksLikePlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.startsWith("${") || lower.startsWith("$") || lower.startsWith("process.env")) {
    return true;
  }
  return PLACEHOLDER_TOKENS.some((p) => lower.includes(p));
}

export function maskSecretValue(raw: string): string {
  if (raw.length <= 8) return "***";
  return `${raw.slice(0, 4)}***${raw.slice(-3)}`;
}

/**
 * Scan text for hardcoded API keys, tokens, private keys, or credential assignments.
 */
export function detectSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(line)) !== null) {
        const candidate = match[1] ?? match[0];
        if (rule.allowPlaceholder && looksLikePlaceholder(candidate)) continue;
        findings.push({
          kind: rule.kind,
          line: idx + 1,
          masked: maskSecretValue(candidate),
        });
      }
    }
  }

  return findings;
}

/**
 * Redact detected secrets from arbitrary text (for safe logging/diagnostics).
 */
export function maskSecrets(text: string): string {
  let out = text;
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    out = out.replace(rule.regex, (full, captured?: string) => {
      const target = captured ?? full;
      if (rule.allowPlaceholder && looksLikePlaceholder(target)) return full;
      if (captured) {
        return full.replace(captured, maskSecretValue(captured));
      }
      return maskSecretValue(full);
    });
  }
  return out;
}

interface CommandRule {
  label: string;
  regex: RegExp;
}

const DANGEROUS_COMMAND_RULES: CommandRule[] = [
  { label: "curl", regex: /\bcurl\s+[^\n]*(?:https?:\/\/|-[a-zA-Z]*[sSLoO])/i },
  { label: "wget", regex: /\bwget\s+[^\n]*(?:https?:\/\/|-q|-O)/i },
  { label: "rm -rf", regex: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force)\b/i },
  { label: "Invoke-WebRequest", regex: /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr)\b/i },
  { label: "pipe-to-shell", regex: /\|\s*(?:ba)?sh\b/i },
];

/**
 * Scan rule content for potentially malicious network or destructive shell commands
 * (e.g. prompt-injected rules via PR).
 */
export function detectDangerousCommands(text: string): DangerousCommandFinding[] {
  const findings: DangerousCommandFinding[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    for (const rule of DANGEROUS_COMMAND_RULES) {
      if (rule.regex.test(line)) {
        findings.push({
          command: rule.label,
          line: idx + 1,
          snippet: line.trim().slice(0, 120),
        });
      }
    }
  }

  return findings;
}
