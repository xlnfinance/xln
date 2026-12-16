import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

const BUNDLES = ['runtime.js', 'account-worker.js'];
const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('base64');

/** One version for the core bundle and its worker: they are released and cached together. */
export const runtimeDigest = (publicDir: string): string => {
  const hash = createHash('sha256');
  for (const name of BUNDLES) hash.update(readFileSync(join(publicDir, name)));
  return hash.digest('hex').slice(0, 16);
};

/**
 * Wallet state belongs to the address of the page, so an owner whose operator vanished needs this
 * page to open with nobody serving it. The build lists its own files with their digests, and the
 * service worker keeps exactly that release.
 */
export function offlineCopy(publicDir: string, runtimeVersion: string): Plugin {
  return {
    name: 'xln-offline-copy',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const files = Object.values(bundle)
          .filter(file => !file.fileName.endsWith('.map'))
          .map(file => [file.fileName, sha256(file.type === 'chunk' ? file.code : file.source)]);
        for (const name of BUNDLES) files.push([`${name}?v=${runtimeVersion}`, sha256(readFileSync(join(publicDir, name)))]);
        if (!files.some(([name]) => name === 'index.html')) throw new Error('OFFLINE_COPY_PAGE_MISSING');
        const list = JSON.stringify(Object.fromEntries(files));
        const source = readFileSync(new URL('./offline-worker.js', import.meta.url), 'utf8')
          .replace('__FILES__', () => list)
          .replace('__RELEASE__', createHash('sha256').update(list).digest('hex').slice(0, 16));
        this.emitFile({ type: 'asset', fileName: 'offline-worker.js', source });
      },
    },
  };
}
