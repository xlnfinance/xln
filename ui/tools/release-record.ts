import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

/**
 * `release.json` names the sources of a build. The extension shows its own record and compares it with the one of the
 * site, because a copy that a person loaded by hand never updates by itself.
 */
export function releaseRecord(): Plugin {
  return {
    name: 'xln-release-record',
    apply: 'build',
    generateBundle() {
      const changed = git('status', '--porcelain', '--untracked-files=no') !== '';
      this.emitFile({
        type: 'asset',
        fileName: 'release.json',
        source: JSON.stringify({
          version: readFileSync(new URL('../../VERSION', import.meta.url), 'utf8').trim(),
          commit: git('rev-parse', 'HEAD') + (changed ? ' with local changes' : ''),
          committedAt: Number(git('show', '-s', '--format=%ct', 'HEAD')) * 1000,
        }) + '\n',
      });
    },
  };
}
