import type { SyncManifest } from './types.ts'

export interface SanitizationViolation {
  path: string
  rule: string
  detail: string
}

export class SanitizationError extends Error {
  readonly violations: SanitizationViolation[]

  constructor(violations: SanitizationViolation[]) {
    const summary = violations
      .map((v) => `[${v.rule}] at ${v.path}: ${v.detail}`)
      .join('; ')
    super(`Blocked unsafe manifest before push: ${summary}`)
    this.name = 'SanitizationError'
    this.violations = violations
  }
}

const SENSITIVE_PATTERNS: Array<{ rule: string; regex: RegExp; detail: string }> = [
  {
    rule: 'github_token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    detail: 'Detected GitHub access token pattern'
  },
  {
    rule: 'aws_access_key',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    detail: 'Detected AWS access key pattern'
  },
  {
    rule: 'api_secret_token',
    regex: /\b(?:sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/,
    detail: 'Detected bearer/API token pattern'
  },
  {
    rule: 'url_embedded_credentials',
    regex: /\b(?:https?|ssh|git):\/\/[^/\s@]+@/i,
    detail: 'Detected credentials embedded in URL userinfo'
  },
  {
    rule: 'private_key_header',
    regex: /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/,
    detail: 'Detected private key block'
  },
  {
    rule: 'local_home_absolute_path',
    regex: /(?:^|[\s"'=:(])(?:file:\/\/)?(?:\/Users\/[^/\s"']+|\/home\/[^/\s"']+|[A-Za-z]:\\Users\\[^\\\s"']+)/,
    detail: 'Detected local user home absolute path'
  },
  {
    rule: 'inline_secret_env',
    regex: /\b(?:GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|PASSWORD|SECRET_KEY)\s*=\s*\S+/i,
    detail: 'Detected inline secret environment assignment'
  }
]

/**
 * Strips any embedded userinfo credentials (e.g. https://user:token@github.com/...) from HTTP(S)/SSH URLs.
 * Keeps standard SCP-style SSH URLs (`git@github.com:owner/repo.git`) intact as they contain no password/token.
 */
export function stripUrlCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return trimmed

  // Keep standard git@host:owner/repo.git SCP syntax untouched if it has no password colon before @
  if (/^git@[a-zA-Z0-9.-]+:[^\s]+$/.test(trimmed)) {
    return trimmed
  }

  // Reject/strip password in SCP syntax like user:pass@host:path
  const scpWithPass = /^[^/\s:@]+:[^/\s@]+@([a-zA-Z0-9.-]+:[^\s]+)$/.exec(trimmed)
  if (scpWithPass) {
    return `git@${scpWithPass[1]}`
  }

  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) {
      parsed.username = ''
      parsed.password = ''
      // Remove any accidental token query params
      for (const key of Array.from(parsed.searchParams.keys())) {
        if (/token|key|secret|pass|auth/i.test(key)) {
          parsed.searchParams.delete(key)
        }
      }
      return parsed.toString().replace(/\/$/, '')
    }
    return trimmed
  } catch {
    return trimmed
  }
}

export function sanitizeHostname(rawHost: string): string {
  const base = rawHost
    .trim()
    .replace(/\.local$/i, '')
    .replace(/\.lan$/i, '')
    .replace(/\.home$/i, '')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (base || 'unknown-host').slice(0, 48)
}

export function normalizeRepoUrlForCompare(rawUrl: string): string {
  const clean = stripUrlCredentials(rawUrl).trim()
  const scpMatch = /^git@([^:]+):(.+)$/.exec(clean)
  if (scpMatch) {
    const host = scpMatch[1].toLowerCase()
    const path = scpMatch[2].replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase()
    return `https://${host}/${path}`
  }
  try {
    const u = new URL(clean)
    const host = u.host.toLowerCase()
    const pathname = u.pathname.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase()
    return `https://${host}${pathname}`
  } catch {
    return clean.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase()
  }
}

function scanValue(value: unknown, path: string, violations: SanitizationViolation[]): void {
  if (typeof value === 'string') {
    for (const pattern of SENSITIVE_PATTERNS) {
      // Allow standard git@host:owner/repo.git (matches neither http/ssh:// nor local path)
      if (pattern.regex.test(value)) {
        violations.push({
          path,
          rule: pattern.rule,
          detail: pattern.detail
        })
      }
    }
    return
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanValue(value[i], `${path}[${i}]`, violations)
    }
    return
  }

  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      scanValue(v, path ? `${path}.${k}` : k, violations)
    }
  }
}

export function scanManifestForSecrets(manifest: SyncManifest): SanitizationViolation[] {
  const violations: SanitizationViolation[] = []
  scanValue(manifest, 'manifest', violations)

  // Extra structural guard: local-path entries must never carry a path or reference field
  for (let i = 0; i < manifest.plugins.length; i++) {
    const plugin = manifest.plugins[i]
    if (plugin.source.kind === 'local-path') {
      const raw = plugin.source as Record<string, unknown>
      if ('path' in raw || 'reference' in raw) {
        violations.push({
          path: `manifest.plugins[${i}].source`,
          rule: 'local_path_field_forbidden',
          detail: 'local-path plugin source must not include path or reference fields'
        })
      }
    }
  }

  return violations
}

export function assertManifestSafeForPush(manifest: SyncManifest): void {
  const violations = scanManifestForSecrets(manifest)
  if (violations.length > 0) {
    throw new SanitizationError(violations)
  }
}
