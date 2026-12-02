import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Prevents repository bloat by blocking large binary artifacts, test recordings,
 * and build outputs from entering tracked Git history.
 *
 * WHY: Git stores every historical version of binary blobs forever; a handful of
 * Playwright traces, videos, or Rust build artifacts can inflate `.git/` past 1 GB
 * and slow down every clone, CI run, and production deploy.
 */
const MAX_TRACKED_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

const BANNED_RULES: readonly Readonly<{
  pattern: RegExp;
  label: string;
  why: string;
  how: string;
}>[] = [
  {
    pattern: /\.(?:webm|mov|mkv|avi)$/i,
    label: 'video-recording',
    why: 'Test video recordings are uncompressible binary blobs that permanently bloat `.git/`.',
    how: 'Keep recordings in `.logs/` (git-ignored) or attach them as CI artifacts; remove with `git rm --cached <path>`.',
  },
  {
    pattern: /\.(?:zip|7z|rar)$/i,
    label: 'archive-blob',
    why: 'Compressed zip archives (e.g. Playwright `trace.zip`) cannot delta-compress in Git.',
    how: 'Store traces in `.logs/` or CI artifacts and commit only compact JSON/Markdown summaries.',
  },
  {
    pattern: /(?:^|\/)(?:\.logs|target\/(?:debug|release)|contracts\/ignition\/deployments)\//,
    label: 'generated-build-or-log-dir',
    why: 'Build caches, Rust `target/`, Hardhat ignition build-info, and `.logs/` are reproducible outputs.',
    how: 'Verify the path is in `.gitignore` and untrack it with `git rm -r --cached <dir>`.',
  },
  {
    pattern: /\.(?:rlib|rmeta|dylib|so|dll|exe|dmg|AppImage)$/i,
    label: 'compiled-binary',
    why: 'Compiled native binaries belong in release assets, never inside source control.',
    how: 'Publish installers/binaries via GitHub Releases and untrack with `git rm --cached <path>`.',
  },
];

// Existing >2 MiB tracked assets only shrink; never add new entries here.
const EXISTING_OVER_2MB_DEBT = new Set<string>([
  'frontend/static/img/bailout.png',
  'frontend/static/img/preview.png',
]);

const isExistingLargeDebtFile = (filePath: string): boolean =>
  EXISTING_OVER_2MB_DEBT.has(filePath) || /^docs\/releases\/data\/0\.1\.\d+\.json$/.test(filePath);

const listTrackedFiles = (repoRoot: string): string[] => {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return output.split('\0').filter(Boolean);
};

const formatMiB = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

const run = (): void => {
  const repoRoot = process.cwd();
  const tracked = listTrackedFiles(repoRoot);
  const violations: string[] = [];
  let debtLargeCount = 0;

  for (const relPath of tracked) {
    for (const rule of BANNED_RULES) {
      if (rule.pattern.test(relPath)) {
        violations.push(
          `[BANNED:${rule.label}] ${relPath}\n  WHY: ${rule.why}\n  HOW: ${rule.how}`,
        );
      }
    }
    const absPath = resolve(repoRoot, relPath);
    if (!existsSync(absPath)) continue;
    const size = statSync(absPath).size;
    if (size > MAX_TRACKED_FILE_BYTES) {
      if (isExistingLargeDebtFile(relPath)) {
        debtLargeCount += 1;
        continue;
      }
      violations.push(
        `[OVERSIZED:${formatMiB(size)} > ${formatMiB(MAX_TRACKED_FILE_BYTES)}] ${relPath}\n` +
          `  WHY: Files over 2 MiB inflate Git history and slow down clones, CI, and production deploys.\n` +
          `  HOW: Compress images (<500 KB WebP/AVIF), move test/build outputs to .logs/ or releases, or run \`git rm --cached ${relPath}\`.`,
      );
    }
  }

  for (const allowed of EXISTING_OVER_2MB_DEBT) {
    const absPath = resolve(repoRoot, allowed);
    if (!existsSync(absPath) || statSync(absPath).size <= MAX_TRACKED_FILE_BYTES) {
      violations.push(
        `[STALE_DEBT_ENTRY] ${allowed}\n` +
          `  WHY: This file was removed or shrunk below 2 MiB; debt lists must only shrink.\n` +
          `  HOW: Delete '${allowed}' from EXISTING_OVER_2MB_DEBT in core/scripts/checks/repository/check-repo-bloat.ts.`,
      );
    }
  }

  if (violations.length > 0) {
    throw new Error(`REPO_BLOAT_CHECK_FAILED (${violations.length} issues):\n\n${violations.join('\n\n')}`);
  }

  console.log(
    `REPO_BLOAT_OK tracked=${tracked.length} maxBytes=${MAX_TRACKED_FILE_BYTES} debtLarge=${debtLargeCount}`,
  );
};

if (import.meta.main) run();
