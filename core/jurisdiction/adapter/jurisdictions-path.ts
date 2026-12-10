export function resolveJurisdictionsJsonPath(): string {
  const overridePath =
    typeof process !== 'undefined' && typeof process.env['XLN_JURISDICTIONS_PATH'] === 'string'
      ? process.env['XLN_JURISDICTIONS_PATH'].trim()
      : '';
  const fileUrl = overridePath.length > 0
    ? new URL(overridePath, new URL(`file://${process.cwd()}/`))
    : new URL('../../../jurisdictions/jurisdictions.json', import.meta.url);
  return decodeURIComponent(fileUrl.pathname);
}

/** The parser consumes the bytes whose digest the operator pinned in preflight. */
export function readJurisdictionsText(path: string): string {
  const fs = require('fs') as typeof import('node:fs');
  const bytes = fs.readFileSync(path);
  const expected = process.env['XLN_JURISDICTIONS_SHA256'];
  if (expected !== undefined) {
    const { createHash } = require('crypto') as typeof import('node:crypto');
    if (createHash('sha256').update(bytes).digest('hex') !== expected) {
      throw new Error('ATTACHED_HUB_RECORD_CHANGED_SINCE_PREFLIGHT');
    }
  }
  return bytes.toString('utf8');
}
