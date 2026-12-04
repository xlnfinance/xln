import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

type Finding = {
  file: string;
  line: number;
  kind: 'explicit-any' | 'double-assertion' | 'ts-suppression' | 'non-null-assertion';
};

const repoRoot = join(import.meta.dir, '../..');
const frontendRoot = join(repoRoot, 'frontend');
const uiRoot = join(repoRoot, 'ui');
const frontendSourceRoot = join(frontendRoot, 'src');
const uiSourceRoot = join(uiRoot, 'src');
// Zero-debt invariant: ui/src has 0 explicit any, 0 double-assertions, 0 suppressions, 0 non-null assertions.
const UI_NON_NULL_BUDGET = 0;

const sourceFiles = (directory: string, includeTsx: boolean): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(target, includeTsx);
    if (!entry.isFile() || target.endsWith('.d.ts') || /\.test\.(?:ts|tsx)$/.test(target)) return [];
    const ok = includeTsx
      ? target.endsWith('.ts') || target.endsWith('.tsx')
      : target.endsWith('.ts') || target.endsWith('.svelte');
    return ok ? [target] : [];
  });

const inspectScript = (
  file: string,
  sourceText: string,
  lineOffset: number,
  checkNonNull: boolean,
): Finding[] => {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, kind);
  const findings: Finding[] = [];
  const record = (node: ts.Node, findingKind: Finding['kind']): void => {
    findings.push({
      file: relative(repoRoot, file),
      line: lineOffset + source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      kind: findingKind,
    });
  };
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) record(node, 'explicit-any');
    if (
      ts.isAsExpression(node) &&
      ts.isAsExpression(node.expression) &&
      node.expression.type.kind === ts.SyntaxKind.UnknownKeyword
    ) {
      record(node, 'double-assertion');
    }
    if (checkNonNull && ts.isNonNullExpression(node)) record(node, 'non-null-assertion');
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
};

const inspectFile = (file: string, checkNonNull: boolean): Finding[] => {
  const text = readFileSync(file, 'utf8');
  const suppressions = text.split(/\r?\n/).flatMap((line, index) =>
    /@ts-(?:ignore|nocheck|expect-error)\b/.test(line)
      ? [{ file: relative(repoRoot, file), line: index + 1, kind: 'ts-suppression' as const }]
      : [],
  );
  if (file.endsWith('.ts') || file.endsWith('.tsx')) {
    return [...inspectScript(file, text, 0, checkNonNull), ...suppressions];
  }
  const scripts = [...text.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  return [
    ...scripts.flatMap((match) => {
      const prefix = text.slice(0, match.index);
      const openingTagLength = match[0].indexOf('>') + 1;
      const lineOffset = prefix.split(/\r?\n/).length - 1 +
        match[0].slice(0, openingTagLength).split(/\r?\n/).length - 1;
      return inspectScript(file, match[1] ?? '', lineOffset, false);
    }),
    ...suppressions,
  ];
};

const frontendFiles = sourceFiles(frontendSourceRoot, false).sort();
const uiFiles = sourceFiles(uiSourceRoot, true).sort();
const frontendFindings = frontendFiles.flatMap(file => inspectFile(file, false));
const uiAllFindings = uiFiles.flatMap(file => inspectFile(file, true));
const uiNonNullFindings = uiAllFindings.filter(finding => finding.kind === 'non-null-assertion');
const hardFindings = [
  ...frontendFindings,
  ...uiAllFindings.filter(finding => finding.kind !== 'non-null-assertion'),
];
if (hardFindings.length > 0 || uiNonNullFindings.length > UI_NON_NULL_BUDGET) {
  console.error('Frontend/UI unsafe TypeScript invariant failed:');
  for (const finding of hardFindings) {
    console.error(`- ${finding.kind} ${finding.file}:${finding.line}`);
  }
  if (uiNonNullFindings.length > UI_NON_NULL_BUDGET) {
    console.error(`- ui non-null-assertion budget exceeded: ${uiNonNullFindings.length} > ${UI_NON_NULL_BUDGET}`);
  }
  process.exit(1);
}

console.log(
  `FRONTEND_UNSAFE_TYPES_OK frontendFiles=${frontendFiles.length} uiFiles=${uiFiles.length} findings=0 uiNonNull=${uiNonNullFindings.length}/${UI_NON_NULL_BUDGET}`,
);
