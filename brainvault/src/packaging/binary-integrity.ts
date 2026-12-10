import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const manifestCache = new Map<string, ReadonlyMap<string, string>>();

function assertNonEmptyString(value: unknown, code: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new Error(code);
  }
  return value;
}

function manifestEntries(packageRoot: string): ReadonlyMap<string, string> {
  const cached = manifestCache.get(packageRoot);
  if (cached !== undefined) return cached;
  const manifestPath = resolve(packageRoot, 'docs/manifest.sha256');
  let mstat: ReturnType<typeof lstatSync>;
  try {
    mstat = lstatSync(manifestPath);
  } catch {
    throw new Error('BRAINVAULT_MANIFEST_UNAVAILABLE');
  }
  if (!mstat.isFile()) throw new Error('BRAINVAULT_MANIFEST_NOT_REGULAR');
  if ((mstat.mode & 0o022) !== 0) throw new Error('BRAINVAULT_MANIFEST_WRITABLE_BY_OTHERS');
  let manifestReal: string;
  try {
    manifestReal = realpathSync(manifestPath);
  } catch {
    throw new Error('BRAINVAULT_MANIFEST_UNAVAILABLE');
  }
  const relManifest = relative(packageRoot, manifestReal).split(sep).join('/');
  if (relManifest !== 'docs/manifest.sha256') {
    throw new Error('BRAINVAULT_MANIFEST_PATH_ALIAS');
  }
  const entries = new Map<string, string>();
  let manifest: string;
  try {
    manifest = readFileSync(manifestReal, 'utf8');
  } catch {
    throw new Error('BRAINVAULT_MANIFEST_UNAVAILABLE');
  }
  const trimmed = manifest.replace(/\r\n/g, '\n').trim();
  if (trimmed.length === 0) throw new Error('BRAINVAULT_MANIFEST_EMPTY');
  for (const [lineIndex, line] of trimmed.split('\n').entries()) {
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (match === null) throw new Error(`BRAINVAULT_MANIFEST_LINE_INVALID:${lineIndex + 1}`);
    const path = match[2]!;
    const parts = path.split('/');
    if (isAbsolute(path) || path.includes('\\') || /[\0-\x1f\x7f]/.test(path)
      || parts.some(part => part === '' || part === '.' || part === '..')) {
      throw new Error(`BRAINVAULT_MANIFEST_PATH_INVALID:${lineIndex + 1}`);
    }
    if (entries.has(path)) throw new Error(`BRAINVAULT_MANIFEST_PATH_DUPLICATE:${lineIndex + 1}`);
    entries.set(path, match[1]!);
  }
  manifestCache.set(packageRoot, entries);
  return entries;
}

export function verifyBundledFile(file: string, packageRoot: string): string {
  const safeFile = assertNonEmptyString(file, 'BRAINVAULT_BINARY_PATH_INVALID');
  const safeRoot = assertNonEmptyString(packageRoot, 'BRAINVAULT_PACKAGE_ROOT_INVALID');
  const requestedRoot = resolve(safeRoot);
  const requestedTarget = resolve(safeFile);
  const requestedPath = relative(requestedRoot, requestedTarget).split(sep).join('/');
  if (requestedPath === '' || requestedPath === '..' || requestedPath.startsWith('../')) {
    throw new Error('BRAINVAULT_BINARY_OUTSIDE_PACKAGE');
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(requestedTarget);
  } catch {
    throw new Error('BRAINVAULT_BINARY_UNAVAILABLE');
  }
  if (!stat.isFile()) throw new Error('BRAINVAULT_BINARY_NOT_REGULAR');

  let root: string;
  let target: string;
  try {
    root = realpathSync(requestedRoot);
    target = realpathSync(requestedTarget);
  } catch {
    throw new Error('BRAINVAULT_BINARY_UNAVAILABLE');
  }
  const actualPath = relative(root, target).split(sep).join('/');
  if (actualPath === '..' || actualPath.startsWith('../')) {
    throw new Error('BRAINVAULT_BINARY_OUTSIDE_PACKAGE');
  }
  if (actualPath !== requestedPath) throw new Error('BRAINVAULT_BINARY_PATH_ALIAS');
  const path = requestedPath;
  const expected = manifestEntries(root).get(path);
  if (expected === undefined) throw new Error('BRAINVAULT_BINARY_UNMANIFESTED');
  if ((stat.mode & 0o022) !== 0) throw new Error('BRAINVAULT_BINARY_WRITABLE_BY_OTHERS');
  let contents: Buffer;
  try {
    contents = readFileSync(target);
  } catch {
    throw new Error('BRAINVAULT_BINARY_UNREADABLE');
  }
  const actual = createHash('sha256').update(contents).digest('hex');
  if (actual !== expected) throw new Error('BRAINVAULT_BINARY_HASH_MISMATCH');
  return target;
}

export function verifyBundledExecutable(executable: string, packageRoot: string): string {
  const target = verifyBundledFile(executable, packageRoot);
  const stat = lstatSync(target);
  if (!stat.isFile()) throw new Error('BRAINVAULT_BINARY_NOT_REGULAR');
  if ((stat.mode & 0o022) !== 0) throw new Error('BRAINVAULT_BINARY_WRITABLE_BY_OTHERS');
  if ((stat.mode & 0o111) === 0) throw new Error('BRAINVAULT_BINARY_NOT_EXECUTABLE');
  return target;
}
