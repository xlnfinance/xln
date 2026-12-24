import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import { resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(import.meta.dir, '../../../ui/src');

/** React ends the whole screen when a render calls fewer or more hooks than the one before it. */
const hooksThatMayBeSkipped = (name: string, text: string): string[] => {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const scan = (owner: ts.FunctionLikeDeclaration): void => {
    let returned = false;
    const visit = (node: ts.Node, skippable: boolean): void => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isCallExpression(node) && (skippable || returned)) {
        const callee = ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText() === 'React'
          ? node.expression.name.text
          : ts.isIdentifier(node.expression) ? node.expression.text : '';
        if (/^use([A-Z]|$)/.test(callee))
          found.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${callee}`);
      }
      const branches: ts.Node[] = [];
      if (ts.isConditionalExpression(node)) branches.push(node.whenTrue, node.whenFalse);
      else if (ts.isIfStatement(node)) branches.push(node.thenStatement, ...(node.elseStatement ? [node.elseStatement] : []));
      else if (ts.isBinaryExpression(node) && ['&&', '||', '??'].includes(node.operatorToken.getText())) branches.push(node.right);
      const block = ts.isIterationStatement(node, false) || ts.isSwitchStatement(node) || ts.isTryStatement(node);
      ts.forEachChild(node, child => visit(child, skippable || block || branches.includes(child)));
      if (ts.isReturnStatement(node)) returned = true;
    };
    if (owner.body) visit(owner.body, false);
  };
  const functions = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && 'body' in node) scan(node as ts.FunctionLikeDeclaration);
    ts.forEachChild(node, functions);
  };
  functions(source);
  return found;
};

test('the scan sees a hook behind a return and behind an operator', () => {
  const component = (body: string): string => `const C = () => { ${body} };`;
  expect(hooksThatMayBeSkipped('a.tsx', component('if (x) return null; useState(0);'))).toEqual(['a.tsx:1 useState']);
  expect(hooksThatMayBeSkipped('a.tsx', component('const y = x ?? f(useApp(s => s.y));'))).toEqual(['a.tsx:1 useApp']);
  expect(hooksThatMayBeSkipped('a.tsx', component('const y = useApp(s => s.y); if (x) return null;'))).toEqual([]);
});

test('every component of the wallet calls the same hooks in every render', async () => {
  const found: string[] = [];
  for await (const file of new Glob('**/*.{ts,tsx}').scan(ROOT))
    found.push(...hooksThatMayBeSkipped(file, await Bun.file(resolve(ROOT, file)).text()));
  expect(found).toEqual([]);
});
