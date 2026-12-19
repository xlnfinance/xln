import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { record } from '../../../core/support/boundary-guards';
import { requireFact } from '../sync/catch-up-proof';

function readRegular<T>(path: string, limit: number, read: (fd: number, size: number) => T) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    requireFact(file.isFile() && file.size > 0 && file.size <= limit, 'RELEASE_FILE_SIZE');
    const result = read(fd, file.size);
    requireFact(readSync(fd, Buffer.alloc(1)) === 0, 'RELEASE_FILE_GREW');
    return result;
  } finally {
    closeSync(fd);
  }
}

export function metadata(path: string) {
  return readRegular(path, 128 * 1024, (fd, size) => {
    const bytes = Buffer.alloc(size);
    requireFact(readSync(fd, bytes) === size, 'RELEASE_SHORT_READ');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { bytes, value: safeParse(text) };
  });
}

function readChunks(fd: number, bytes: number, consume: (chunk: Buffer) => void) {
  const buffer = Buffer.alloc(Math.min(bytes, 1024 * 1024));
  let remaining = bytes;
  while (remaining > 0) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
    requireFact(count > 0, 'RELEASE_SHORT_READ');
    consume(buffer.subarray(0, count));
    remaining -= count;
  }
}

export function copyArchive(source: string, destination: string, size: number) {
  readRegular(source, size, (fd, bytes) => {
    requireFact(bytes === size, 'RELEASE_COPY_SIZE');
    const out = openSync(destination, 'wx', 0o600);
    try {
      readChunks(fd, bytes, chunk => writeFileSync(out, chunk));
    } finally {
      closeSync(out);
    }
  });
}

function asset(directory: string, kind: 'node' | 'react', version: string) {
  const name = `xlnc-${kind}-${version}.tar.gz`;
  return readRegular(join(directory, name), 4 * 1024 ** 3, (fd, bytes) => {
    const hash = createHash('sha256');
    readChunks(fd, bytes, chunk => hash.update(chunk));
    return {
      name,
      kind,
      platform: kind === 'node' ? 'jvm' : 'web',
      bytes,
      sha256: hash.digest('hex'),
      url: `https://github.com/xlnfinance/xln/releases/download/v${version}/${name}`,
    };
  });
}

// Same release-manifest.json fields and encoding as scripts/release/build-release-manifest.ts.
// Rebuild the entire expected file on verification. No supplied path, URL or command is followed.
export function buildManifest(directory: string, raw: unknown) {
  const { version, commit, generatedAt } = record(raw, 'RELEASE_MANIFEST');
  requireFact(
    typeof version === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version),
    'RELEASE_VERSION',
  );
  requireFact(typeof commit === 'string' && /^(?!0{40}$)[a-f0-9]{40}$/.test(commit), 'RELEASE_COMMIT');
  requireFact(
    typeof generatedAt === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(generatedAt) &&
      new Date(generatedAt).toISOString() === generatedAt,
    'RELEASE_DATE',
  );
  const product = 'xln finance';
  const channel = { entry: 'github-release', update: 'xlnc-signed-release' };
  const manifest = {
    schemaVersion: 1,
    product,
    version,
    tag: `v${version}`,
    commit,
    generatedAt,
    distribution: {
      schemaVersion: 1,
      product,
      repository: 'xlnfinance/xln',
      package: 'xlnfinance',
      channels: { node: channel, react: channel },
    },
    assets: [asset(directory, 'node', version), asset(directory, 'react', version)],
  };
  return { version, commit, assets: manifest.assets, bytes: Buffer.from(safeStringify(manifest, 2) + '\n') };
}
