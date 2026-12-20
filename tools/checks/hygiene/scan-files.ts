import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export type CheckOutcome = Readonly<{
  name: string;
  ok: boolean;
  summary: string;
  details: readonly string[];
}>;

const SKIP_DIRS = new Set([
  'node_modules',
  'target',
  'build',
  'dist',
  '.svelte-kit',
  '.git',
  'typechain-types',
  '__tests__',
  'fixtures',
  'tests',
  'benches',
]);

const isTestFile = (name: string): boolean =>
  name.endsWith('.test.ts') ||
  name.endsWith('.spec.ts') ||
  name.endsWith('.test.js') ||
  name === 'tests.rs';

export const collectSourceFiles = (
  repoRoot: string,
  rootDirs: readonly string[],
  extensions: readonly string[],
  options?: Readonly<{ includeTests?: boolean }>,
): string[] => {
  const results: string[] = [];
  const visit = (absDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) && !(options?.includeTests && entry.name === 'tests')) continue;
        visit(join(absDir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!options?.includeTests && isTestFile(entry.name)) continue;
      if (!extensions.some(ext => entry.name.endsWith(ext))) continue;
      results.push(relative(repoRoot, join(absDir, entry.name)));
    }
  };
  for (const dir of rootDirs) {
    visit(join(repoRoot, dir));
  }
  return results;
};

export const countDirectoryLines = (
  repoRoot: string,
  relDir: string,
  extensions: readonly string[],
): number => {
  const files = collectSourceFiles(repoRoot, [relDir], extensions);
  let total = 0;
  for (const rel of files) {
    const content = readFileSync(join(repoRoot, rel), 'utf8');
    total += content.length === 0 ? 0 : content.split('\n').length;
  }
  return total;
};

export const stripCommentsPreserveLines = (source: string): string => {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  while (i < source.length) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (!inSingle && !inDouble && !inTemplate) {
      if (ch === '/' && next === '/') {
        while (i < source.length && source[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') out += '\n';
          i += 1;
        }
        i += 2;
        continue;
      }
    }
    if (ch === '\\' && (inSingle || inDouble || inTemplate)) {
      out += ch + next;
      i += 2;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inTemplate && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inTemplate = !inTemplate;
    out += ch;
    i += 1;
  }
  return out;
};

export const stripRustCfgTestBlocks = (source: string): string => {
  const lines = source.split('\n');
  const out: string[] = [];
  let skipping = false;
  let pendingCfgTest = false;
  let braceDepth = 0;
  let sawOpenBrace = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!skipping) {
      if (/^#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(trimmed)) {
        pendingCfgTest = true;
        out.push('');
        continue;
      }
      if (pendingCfgTest) {
        if (trimmed === '' || trimmed.startsWith('#[')) {
          out.push('');
          continue;
        }
        if (/^(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+/.test(trimmed) && !trimmed.endsWith(';')) {
          skipping = true;
          pendingCfgTest = false;
          sawOpenBrace = false;
          braceDepth = 0;
        } else {
          pendingCfgTest = false;
          out.push(line);
          continue;
        }
      } else {
        out.push(line);
        continue;
      }
    }
    for (const ch of line) {
      if (ch === '{') {
        braceDepth += 1;
        sawOpenBrace = true;
      } else if (ch === '}') {
        braceDepth -= 1;
      }
    }
    out.push('');
    if (sawOpenBrace && braceDepth <= 0) {
      skipping = false;
      sawOpenBrace = false;
      braceDepth = 0;
    }
  }
  return out.join('\n');
};

export const readFileIfExists = (absPath: string): string | null => {
  try {
    return statSync(absPath).isFile() ? readFileSync(absPath, 'utf8') : null;
  } catch {
    return null;
  }
};
