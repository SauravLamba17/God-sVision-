// Pre-commit secret check (no binary needed).   npm run secrets:staged
// Runs from .githooks/pre-commit (core.hooksPath is set by `npm install` via "prepare").
// Blocks the commit when the STAGED changes contain:
//   1. any .env* file except .env.example;
//   2. the exact value of any variable in the local .env / .env.local (the strongest signal);
//   3. a known key format (AWS, Google, Stripe, GitHub, Slack, Resend, private keys,
//      postgres URLs with a password, JWTs) or a high-entropy KEY/SECRET/TOKEN/PASSWORD= value.
// Findings print the variable/rule and at most the first 4 characters. Bypass only
// for a reviewed false positive: git commit --no-verify. CI (gitleaks) still scans.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const PATTERNS = {
  'aws-access-key': /AKIA[0-9A-Z]{16}/g,
  'google-api-key': /AIza[0-9A-Za-z_-]{35}/g,
  'stripe-key': /\b[sr]k_(?:live|test)_[0-9a-zA-Z]{16,}/g,
  'github-token': /\bgh[pousr]_[0-9A-Za-z]{30,}/g,
  'slack-token': /\bxox[baprs]-[0-9A-Za-z-]{10,}/g,
  'private-key': /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  'postgres-url-with-password': /postgres(?:ql)?:\/\/[^:\s'"/]+:[^@\s'"]{6,}@[^\s'"]+/g,
  'resend-key': /\bre_[0-9A-Za-z]{20,}/g,
  'jwt': /\beyJ[0-9A-Za-z_-]{15,}\.[0-9A-Za-z_-]{15,}\.[0-9A-Za-z_-]{10,}/g,
}
// [ \t]* not \s*: an empty `KEY=` must not swallow the next line's text.
const ASSIGN = /\b([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)[ \t]*[=:][ \t]*["']?([A-Za-z0-9_\-/+.=]{16,})/g

const entropy = s => { const f = {}; for (const c of s) f[c] = (f[c] ?? 0) + 1; return -Object.values(f).reduce((a, n) => a + (n / s.length) * Math.log2(n / s.length), 0) }
const mask = v => `${v.slice(0, 4)}…`

/** Values worth matching exactly: long, not placeholders. */
export function envValues(text) {
  const out = {}
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (!m) continue
    const v = m[2].trim().replace(/^["']|["']$/g, '')
    if (v.length >= 12 && !/^(your|get_|paste|changeme|http:\/\/localhost)/i.test(v)) out[m[1]] = v
  }
  return out
}

/** Findings for added text (diff lines without the leading '+'). */
export function scanText(text, values = {}) {
  const found = []
  for (const [name, v] of Object.entries(values)) if (text.includes(v)) found.push(`value of ${name} (${mask(v)})`)
  for (const [rule, re] of Object.entries(PATTERNS)) for (const m of text.matchAll(re)) found.push(`${rule} (${mask(m[0])})`)
  for (const m of text.matchAll(ASSIGN)) {
    const line = text.slice(text.lastIndexOf('\n', m.index) + 1, text.indexOf('\n', m.index) >>> 0)
    if (/process\.env|example|placeholder|your[-_]/i.test(line) || entropy(m[2]) < 3.5) continue
    found.push(`${m[1]}= high-entropy value (${mask(m[2])})`)
  }
  return [...new Set(found)]
}

/** Staged paths that must never be committed. */
export const blockedPath = p => /(^|\/)\.env(\.[^/]*)?$/.test(p) && !p.endsWith('.env.example')

function main() {
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const files = git('diff', '--cached', '--name-only', '--diff-filter=ACMR').split('\n').filter(Boolean)
  const problems = files.filter(blockedPath).map(f => `${f}: env files must not be committed`)
  const added = git('diff', '--cached', '-U0', '--no-color', '--diff-filter=ACMR')
    .split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1)).join('\n')
  let values = {}
  for (const f of ['.env', '.env.local']) if (fs.existsSync(f)) values = { ...values, ...envValues(fs.readFileSync(f, 'utf8')) }
  problems.push(...scanText(added, values))
  if (problems.length) {
    console.error('✖ secret check: commit blocked\n  ' + problems.join('\n  ') + '\n  (reviewed false positive? git commit --no-verify)')
    process.exit(1)
  }
  console.log(`✓ secret check: ${files.length} staged file(s) clean`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()
