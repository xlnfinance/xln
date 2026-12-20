import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectSourceFiles, stripCommentsPreserveLines, type CheckOutcome } from './scan-files';

type PrefixConstant = Readonly<{
  name: string;
  literal: string;
  file: string;
}>;

const DEAD_EMIT_ALLOWLIST = new Set<string>([
  // Add intentionally external-only prefixes here with justification.
]);

const collectPrefixConstants = (
  repoRoot: string,
  files: readonly string[],
): PrefixConstant[] => {
  const found: PrefixConstant[] = [];
  const re = /const\s+([A-Z][A-Z0-9_]{3,})\s*=\s*['"]([A-Z][A-Z0-9]*_[A-Z0-9_.:/-]{4,})['"]/g;
  for (const rel of files) {
    // Policy check scripts intentionally match comment directives that never appear as string literals.
    if (rel.startsWith('core/scripts/checks/')) continue;
    const cleaned = stripCommentsPreserveLines(readFileSync(join(repoRoot, rel), 'utf8'));
    for (const match of cleaned.matchAll(re)) {
      const name = match[1];
      const literal = match[2];
      if (!name || !literal) continue;
      if (DEAD_EMIT_ALLOWLIST.has(name)) continue;
      found.push({ name, literal, file: rel });
    }
  }
  return found;
};

const isCheckedOnly = (constant: PrefixConstant, corpus: readonly Readonly<{ file: string; text: string }>[]): boolean => {
  let checkerSites = 0;
  let producerSites = 0;
  const checkRe = new RegExp(`(?:startsWith|includes|indexOf|===|!==)\\s*\\(?\\s*${constant.name}\\b`);
  const literalEscaped = constant.literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const literalProdRe = new RegExp(`(?:['"\`])${literalEscaped}`);
  const identRe = new RegExp(`\\b${constant.name}\\b`, 'g');
  const declRe = new RegExp(`const\\s+${constant.name}\\s*=\\s*['"]${literalEscaped}['"]`);

  for (const entry of corpus) {
    const text = entry.text;
    const withoutDecl = text.replace(declRe, '');
    if (checkRe.test(withoutDecl)) checkerSites += 1;
    for (const match of withoutDecl.matchAll(identRe)) {
      const idx = match.index ?? 0;
      const before = withoutDecl.slice(Math.max(0, idx - 24), idx);
      if (/(?:startsWith|includes|indexOf|===|!==)\s*\(?\s*$/.test(before)) continue;
      if (/export\s+/.test(before)) continue;
      producerSites += 1;
    }
    if (literalProdRe.test(withoutDecl)) {
      for (const match of withoutDecl.matchAll(new RegExp(literalProdRe.source, 'g'))) {
        const idx = match.index ?? 0;
        const before = withoutDecl.slice(Math.max(0, idx - 24), idx);
        if (/(?:startsWith|includes|indexOf|===|!==)\s*\(?\s*$/.test(before)) continue;
        producerSites += 1;
      }
    }
  }
  return checkerSites > 0 && producerSites === 0;
};

export const runDeadEmitsCheck = (repoRoot: string): CheckOutcome => {
  const files = collectSourceFiles(repoRoot, ['core', 'custody'], ['.ts']);
  const corpus = files.map(file => ({
    file,
    text: stripCommentsPreserveLines(readFileSync(join(repoRoot, file), 'utf8')),
  }));
  const constants = collectPrefixConstants(repoRoot, files);
  const dead: string[] = [];
  for (const constant of constants) {
    if (isCheckedOnly(constant, corpus)) {
      dead.push(`DEAD_EMIT_PREFIX:${constant.name}='${constant.literal}' (${constant.file})`);
    }
  }
  return {
    name: 'dead-emits',
    ok: dead.length === 0,
    summary: `checked=${constants.length} dead=${dead.length}`,
    details: dead,
  };
};
