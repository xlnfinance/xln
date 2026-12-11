/**
 * Enforce the Runtime exception taxonomy (docs/runtime/exception-taxonomy.md).
 *
 * Parses TypeScript, so comments and string literals are not matches.
 * consensus/ is at the folder-width cap, so this check lives under policy/.
 *
 * Ceilings: a rejection handler passed through another module is not seen.
 * `globalThis[nonLiteral]` is not treated as `process`. A method call
 * `obj.readRuntimeEnv()` is not the env function; the identifier and its
 * aliases are. Exported functions of runtime-process.ts and runtime-flags.ts
 * are discovered from their bodies and call chains. The identifier
 * `runtimeProcessEnv` and a property of that name are env objects.
 * `ingressRejectMode` is always a hit. INTENTIONAL_POLICY_BOUNDARY is the
 * one debt row for discard.ts::rejectedIngressPolicy.
 * `Error()` and `new Error()` are both raw rejects in the reject handlers.
 * A `const` binding covers its whole block.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';

export type TaxonomyRule = 'empty-catch' | 'swallow-promise' | 'process-env' | 'raw-reject-throw';

export type TaxonomyFinding = {
  file: string;
  line: number;
  rule: TaxonomyRule;
  fn: string;
};

export type TaxonomyDebt = {
  file: string;
  fn: string;
  rule: TaxonomyRule;
  reason: string;
};

const SCAN_ROOTS = ['core/runtime', 'core/entity', 'core/account'] as const;
const TRANSITION_ROOTS = ['core/runtime/frame', 'core/entity', 'core/account'] as const;
const REJECT_HANDLERS = new Set([
  'core/runtime/frame/intake/discard.ts',
  'core/runtime/frame/intake/admission.ts',
  'core/runtime/mempool/entity-inputs.ts',
  'core/runtime/loop/loop-failure.ts',
]);
const OUT_OF_TRACK = 'entity/account track; recorded on e426837e6; a new or moved hit fails';

const debt = (
  file: string,
  fn: string,
  rule: TaxonomyRule,
  reason = OUT_OF_TRACK,
): TaxonomyDebt => ({ file, fn, rule, reason });

/** One row per inspected hit. Duplicate rows are duplicate hits, not a wildcard. */
export const TAXONOMY_BASELINE_DEBT: readonly TaxonomyDebt[] = [
  debt('core/entity/consensus/proposal/start.ts', 'startEarlyManifestSignatures', 'swallow-promise', `${OUT_OF_TRACK}; early signDigestsBatch rejection is awaited in signProposalManifest`),
  debt('core/entity/state/engine-leaf/verify.ts', 'RSCORE_CUTOVER_VERIFY', 'process-env', `${OUT_OF_TRACK}; XLN_RSCORE_CUTOVER_TRUST_ENGINE changes leaf re-derivation`),
  debt('core/entity/tx/handlers/account/index.ts', 'ACCOUNT_INPUT_PROFILE', 'process-env'),
  debt('core/entity/tx/handlers/account/index.ts', 'ACCOUNT_INPUT_PROFILE', 'process-env'),
  debt('core/entity/tx/handlers/account/index.ts', 'ACCOUNT_INPUT_SLOW_MS', 'process-env'),
  debt('core/entity/tx/handlers/account/index.ts', 'accountInputProfileEnabled', 'process-env'),
  debt('core/entity/tx/handlers/account/index.ts', 'accountInputProfileEnabled', 'process-env'),
  debt('core/entity/tx/handlers/account/index.ts', 'configured', 'process-env'),
  debt('core/account/consensus/proposal/propose.ts', 'ACCOUNT_PROPOSAL_PROFILE', 'process-env'),
  debt('core/account/consensus/proposal/propose.ts', 'ACCOUNT_PROPOSAL_SLOW_MS', 'process-env'),
  debt('core/entity/consensus/input/admission.ts', 'admitEntityTransactions', 'process-env', `${OUT_OF_TRACK}; XLN_STORAGE_DEBUG_REPLICA_META gates a log`),
  debt('core/entity/consensus/input/consensus.ts', 'ENTITY_PROPOSAL_TRACE', 'process-env'),
  debt('core/entity/consensus/frame/profile.ts', 'ENTITY_FRAME_PROFILE', 'process-env'),
  debt('core/entity/consensus/frame/profile.ts', 'ENTITY_FRAME_PROFILE', 'process-env'),
  debt('core/entity/consensus/frame/profile.ts', 'ENTITY_FRAME_PROFILE', 'process-env'),
  debt('core/entity/consensus/frame/profile.ts', 'ENTITY_FRAME_SLOW_MS', 'process-env'),
  debt('core/entity/consensus/proposal/selection.ts', 'logReplicaMetaSelection', 'process-env', `${OUT_OF_TRACK}; XLN_STORAGE_DEBUG_REPLICA_META gates a log`),
  debt('core/entity/consensus/state-root.ts', 'entityRootProfileEnabled', 'process-env', `${OUT_OF_TRACK}; readRuntimeEnv('XLN_ENTITY_STATE_ROOT_PROFILE')`),
  debt('core/entity/consensus/state-root.ts', 'auditEntityStateRootAtCheckpoint', 'process-env', `${OUT_OF_TRACK}; readRuntimeEnv('XLN_ENTITY_STATE_ROOT_AUDIT') gates the cold oracle`),
  debt('core/account/commitment/state-root.ts', 'explicitProfile', 'process-env', `${OUT_OF_TRACK}; readRuntimeEnv('XLN_ACCOUNT_STATE_ROOT_PROFILE')`),
  debt('core/entity/tx/j-events-htlc/index.ts', 'decodeClauseEvaluatorArgs', 'empty-catch', `${OUT_OF_TRACK}; malformed ClauseEvaluator bytes decode as empty, matching Solidity`),
  debt('core/entity/tx/j-events-htlc/index.ts', 'decodeClauseEvaluatorArgs', 'empty-catch', `${OUT_OF_TRACK}; malformed ClauseEvaluator bytes decode as empty, matching Solidity`),
  debt('core/entity/consensus/leader/bft-round.ts', 'computeSafeAuthorityBoardHash', 'empty-catch', `${OUT_OF_TRACK}; dev-alias boards without EOA/env seed return null`),
  debt('core/entity/consensus/leader/bft-round.ts', 'resolvePendingHandoverConfig', 'empty-catch', `${OUT_OF_TRACK}; missing or incomplete pending handover config returns null`),
  debt('core/entity/consensus/leader/bft-votes.ts', 'projectCommittedLockedQC', 'empty-catch', `${OUT_OF_TRACK}; dev-alias boards without EOA/env seed skip boardHash match`),
  debt('core/account/crypto.ts', 'recoverAddressFromDigestSignature', 'empty-catch', `${OUT_OF_TRACK}; a malformed signature is null, not a thrown verifier error`),
  debt('core/account/crypto.ts', 'addressFromPublicKey', 'empty-catch', `${OUT_OF_TRACK}; a malformed public key is null, not a thrown verifier error`),
  debt('core/entity/consensus/frame/profile.ts', 'entityFrameProfileEnabled', 'process-env', `${OUT_OF_TRACK}; isRuntimePerfProfileEnabled reads the entity frame flags`),
  debt('core/entity/consensus/frame/profile.ts', 'entityFrameSlowMs', 'process-env', `${OUT_OF_TRACK}; readRuntimePerfSlowMs reads XLN_ENTITY_FRAME_SLOW_MS`),
  debt('core/account/consensus/proposal/propose.ts', 'accountProposalProfileEnabled', 'process-env', `${OUT_OF_TRACK}; isRuntimePerfProfileEnabled reads XLN_ACCOUNT_PROPOSAL_PROFILE`),
  debt('core/account/consensus/proposal/propose.ts', 'accountProposalSlowMs', 'process-env', `${OUT_OF_TRACK}; readRuntimePerfSlowMs reads XLN_ACCOUNT_PROPOSAL_SLOW_MS`),
];

/** One reported frame call. classifyFindings consumes each row once; a missing call is STALE_DEBT. */
export const INTENTIONAL_POLICY_BOUNDARY: readonly TaxonomyDebt[] = [
  debt(
    'core/runtime/frame/intake/discard.ts',
    'rejectedIngressPolicy',
    'process-env',
    'the one frame call of ingressRejectMode reads NODE_ENV / XLN_REJECT_FAIL_FAST',
  ),
];

type Scope = {
  envRoot: Set<string>;
  envValue: Set<string>;
  envFn: Set<string>;
  policyFn: Set<string>;
  errorAlias: Set<string>;
  errorShadow: Set<string>;
  silent: Map<string, boolean>;
  forward: Map<string, ReadonlySet<number>>;
};

const emptyScope = (): Scope => ({
  envRoot: new Set(),
  envValue: new Set(),
  envFn: new Set(),
  policyFn: new Set(),
  errorAlias: new Set(),
  errorShadow: new Set(),
  silent: new Map(),
  forward: new Map(),
});

const childScope = (parent: Scope): Scope => ({
  envRoot: new Set(parent.envRoot),
  envValue: new Set(parent.envValue),
  envFn: new Set(parent.envFn),
  policyFn: new Set(parent.policyFn),
  errorAlias: new Set(parent.errorAlias),
  errorShadow: new Set(parent.errorShadow),
  silent: new Map(parent.silent),
  forward: new Map(parent.forward),
});

const under = (file: string, roots: readonly string[]): boolean =>
  roots.some(root => file === root || file.startsWith(`${root}/`));

const listFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const path = join(directory, entry.name);
  if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : listFiles(path);
  return entry.isFile() && path.endsWith('.ts') && !path.endsWith('.d.ts') ? [path] : [];
});

const lineOf = (source: ts.SourceFile, node: ts.Node): number =>
  source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

const ownerName = (node: ts.Node, source: ts.SourceFile): string => {
  let current: ts.Node | undefined = node;
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (ts.isMethodDeclaration(current)) return current.name.getText(source);
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text;
    if (ts.isFunctionLike(current) && current.name && ts.isIdentifier(current.name)) return current.name.text;
    current = current.parent;
  }
  return '<module>';
};

const unwrap = (expression: ts.Expression): ts.Expression => {
  let node = expression;
  while (
    ts.isParenthesizedExpression(node)
    || ts.isAsExpression(node)
    || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node)
  ) node = node.expression;
  return node;
};

const accessedName = (node: ts.Node): string | undefined => {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    const argument = node.argumentExpression;
    if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) return argument.text;
  }
  return undefined;
};

const isFunctionBody = (node: ts.Expression): node is ts.ArrowFunction | ts.FunctionExpression =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node);

const isVoidLike = (expression: ts.Expression): boolean => {
  const node = unwrap(expression);
  if (node.kind === ts.SyntaxKind.UndefinedKeyword || node.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(node) && node.text === 'undefined') return true;
  if (!ts.isVoidExpression(node)) return false;
  const inner = unwrap(node.expression);
  return (ts.isNumericLiteral(inner) && inner.text === '0') || isVoidLike(inner);
};

const silentBlock = (block: ts.Block): boolean =>
  block.statements.length === 0
  || block.statements.every(statement =>
    statement.kind === ts.SyntaxKind.EmptyStatement
    || (ts.isReturnStatement(statement)
      && (statement.expression === undefined || isVoidLike(statement.expression))));

const silentBody = (body: ts.ConciseBody): boolean => {
  if (!ts.isBlock(body)) return isVoidLike(body);
  if (silentBlock(body)) return true;
  const only = body.statements[0];
  if (body.statements.length !== 1 || only === undefined || !ts.isReturnStatement(only)) return false;
  return only.expression === undefined || isVoidLike(only.expression);
};

const isGlobalThis = (expression: ts.Expression): boolean => {
  const node = unwrap(expression);
  return ts.isIdentifier(node) && node.text === 'globalThis';
};

const ENV_MODULE_PATHS = [
  'core/support/process/runtime-process.ts',
  'core/support/performance/runtime-flags.ts',
] as const;

type EnvFnFact = { exported: boolean; direct: boolean; calls: ReadonlySet<string> };

const envModuleRoot = (): string => join(import.meta.dir, '..', '..', '..', '..');

const statementIsExported = (node: ts.VariableStatement | ts.FunctionDeclaration): boolean =>
  node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;

const localEnvRoot = (expression: ts.Expression, locals: ReadonlyMap<string, 'root' | 'object'>): boolean => {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) {
    return node.text === 'process' || node.text === 'nodeProcess' || locals.get(node.text) === 'root';
  }
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
  return accessedName(node) === 'process' && isGlobalThis(node.expression);
};

const localEnvObject = (expression: ts.Expression, locals: ReadonlyMap<string, 'root' | 'object'>): boolean => {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return node.text === 'runtimeProcessEnv' || locals.get(node.text) === 'object';
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
  return accessedName(node) === 'env' && localEnvRoot(node.expression, locals);
};

const functionReadsEnv = (body: ts.Node): { direct: boolean; calls: Set<string> } => {
  const locals = new Map<string, 'root' | 'object'>();
  const calls = new Set<string>();
  let direct = false;
  const bindLocal = (name: string, initializer: ts.Expression | undefined): void => {
    if (!initializer) return;
    const value = unwrap(initializer);
    if (localEnvObject(value, locals)) locals.set(name, 'object');
    else if (localEnvRoot(value, locals)) locals.set(name, 'root');
  };
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.initializer) walk(node.initializer);
      bindLocal(node.name.text, node.initializer);
      return;
    }
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && localEnvObject(node.expression, locals)
    ) direct = true;
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isIdentifier(callee)) calls.add(callee.text);
    }
    ts.forEachChild(node, walk);
  };
  walk(body);
  return { direct, calls };
};

const recordEnvFunction = (
  facts: Map<string, EnvFnFact>,
  name: string,
  exported: boolean,
  body: ts.Node,
): void => {
  const read = functionReadsEnv(body);
  facts.set(name, { exported, direct: read.direct, calls: read.calls });
};

const collectEnvModuleFacts = (file: string): Map<string, EnvFnFact> => {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const facts = new Map<string, EnvFnFact>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      recordEnvFunction(facts, statement.name.text, statementIsExported(statement), statement.body);
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      const value = unwrap(declaration.initializer);
      if (!isFunctionBody(value)) continue;
      recordEnvFunction(facts, declaration.name.text, statementIsExported(statement), value.body);
    }
  }
  return facts;
};

let discoveredEnvFns: ReadonlySet<string> | undefined;

/** Exported functions in runtime-process.ts and runtime-flags.ts that read env, directly or through a call. */
export const discoverEnvFunctions = (): ReadonlySet<string> => {
  if (discoveredEnvFns) return discoveredEnvFns;
  const facts = new Map<string, EnvFnFact>();
  for (const path of ENV_MODULE_PATHS) {
    for (const [name, fact] of collectEnvModuleFacts(join(envModuleRoot(), path))) facts.set(name, fact);
  }
  const reads = new Set<string>();
  for (const [name, fact] of facts) if (fact.direct) reads.add(name);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, fact] of facts) {
      if (reads.has(name)) continue;
      if ([...fact.calls].some(call => reads.has(call))) {
        reads.add(name);
        changed = true;
      }
    }
  }
  discoveredEnvFns = new Set([...facts].filter(([name, fact]) => fact.exported && reads.has(name)).map(([name]) => name));
  return discoveredEnvFns;
};

const flaggedEnvFn = (name: string): boolean => discoverEnvFunctions().has(name);

const isPolicyFnName = (name: string, scope: Scope): boolean =>
  name === 'ingressRejectMode' || scope.policyFn.has(name);

const isEnvRootExpr = (expression: ts.Expression, scope: Scope): boolean => {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) {
    return node.text === 'process' || node.text === 'nodeProcess' || scope.envRoot.has(node.text);
  }
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
  return accessedName(node) === 'process' && isGlobalThis(node.expression);
};

const isEnvObjectExpr = (expression: ts.Expression, scope: Scope): boolean => {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return node.text === 'runtimeProcessEnv' || scope.envValue.has(node.text);
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
  if (accessedName(node) === 'runtimeProcessEnv') return true;
  return accessedName(node) === 'env' && isEnvRootExpr(node.expression, scope);
};

const isEnvFnName = (name: string, scope: Scope): boolean =>
  flaggedEnvFn(name) || scope.envFn.has(name);

const isErrorValue = (expression: ts.Expression, scope: Scope): boolean => {
  const node = unwrap(expression);
  if (!ts.isIdentifier(node)) return false;
  if (scope.errorAlias.has(node.text)) return true;
  return node.text === 'Error' && !scope.errorShadow.has(node.text);
};

const clearName = (scope: Scope, name: string): void => {
  scope.envRoot.delete(name);
  scope.envValue.delete(name);
  scope.envFn.delete(name);
  scope.policyFn.delete(name);
  scope.errorAlias.delete(name);
  scope.silent.delete(name);
  scope.forward.delete(name);
  if (name === 'Error') scope.errorShadow.add(name);
};

const rejectionArgument = (node: ts.CallExpression): ts.Expression | undefined => {
  const callee = unwrap(node.expression);
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return undefined;
  const name = accessedName(callee);
  if (name === 'catch') return node.arguments[0];
  if (name === 'then') return node.arguments[1];
  return undefined;
};

const forwardedParams = (
  parameters: readonly ts.ParameterDeclaration[],
  body: ts.Node,
): ReadonlySet<number> => {
  const names = parameters.map(parameter => ts.isIdentifier(parameter.name) ? parameter.name.text : '');
  const indexes = new Set<number>();
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const handler = rejectionArgument(node);
      const target = handler === undefined ? undefined : unwrap(handler);
      if (target && ts.isIdentifier(target)) {
        const index = names.indexOf(target.text);
        if (index >= 0) indexes.add(index);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(body);
  return indexes;
};

const rememberCallable = (
  scope: Scope,
  name: string,
  parameters: readonly ts.ParameterDeclaration[],
  body: ts.ConciseBody,
): void => {
  clearName(scope, name);
  scope.silent.set(name, silentBody(body));
  const forwarded = forwardedParams(parameters, body);
  if (forwarded.size > 0) scope.forward.set(name, forwarded);
};

const bindName = (scope: Scope, name: string, initializer: ts.Expression | undefined): void => {
  clearName(scope, name);
  if (!initializer) return;
  const value = unwrap(initializer);
  if (isEnvRootExpr(value, scope)) scope.envRoot.add(name);
  else if (isEnvObjectExpr(value, scope)) scope.envValue.add(name);
  else if (ts.isIdentifier(value) && isPolicyFnName(value.text, scope)) scope.policyFn.add(name);
  else if (ts.isIdentifier(value) && isEnvFnName(value.text, scope)) scope.envFn.add(name);
  else if (isErrorValue(value, scope)) scope.errorAlias.add(name);
  else if (isFunctionBody(value)) rememberCallable(scope, name, value.parameters, value.body);
};

const bindingProp = (element: ts.BindingElement): string | undefined => {
  if (element.propertyName) {
    if (ts.isIdentifier(element.propertyName) || ts.isStringLiteral(element.propertyName)) {
      return element.propertyName.text;
    }
    return undefined;
  }
  return ts.isIdentifier(element.name) ? element.name.text : undefined;
};

const bindObjectPattern = (scope: Scope, pattern: ts.ObjectBindingPattern, initializer: ts.Expression): void => {
  const init = unwrap(initializer);
  for (const element of pattern.elements) {
    if (element.dotDotDotToken) continue;
    const prop = bindingProp(element);
    if (ts.isObjectBindingPattern(element.name)) {
      if (prop === 'process' && isGlobalThis(init)) {
        for (const inner of element.name.elements) {
          if (!ts.isIdentifier(inner.name)) continue;
          clearName(scope, inner.name.text);
          if (bindingProp(inner) === 'env') scope.envValue.add(inner.name.text);
        }
      }
      continue;
    }
    if (!ts.isIdentifier(element.name) || prop === undefined) continue;
    clearName(scope, element.name.text);
    if (prop === 'env' && isEnvRootExpr(init, scope)) scope.envValue.add(element.name.text);
    if (prop === 'process' && isGlobalThis(init)) scope.envRoot.add(element.name.text);
  }
};

const bindDecl = (scope: Scope, declaration: ts.VariableDeclaration): void => {
  if (ts.isIdentifier(declaration.name)) {
    bindName(scope, declaration.name.text, declaration.initializer);
    return;
  }
  if (ts.isObjectBindingPattern(declaration.name) && declaration.initializer) {
    bindObjectPattern(scope, declaration.name, declaration.initializer);
  }
};

const bindStatement = (scope: Scope, statement: ts.Statement): void => {
  if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
    rememberCallable(scope, statement.name.text, statement.parameters, statement.body);
  }
  if (!ts.isVariableStatement(statement)) return;
  for (const declaration of statement.declarationList.declarations) bindDecl(scope, declaration);
};

const bindList = (scope: Scope, statements: readonly ts.Statement[]): void => {
  for (const statement of statements) bindStatement(scope, statement);
};

const moduleBase = (specifier: string): string =>
  specifier.replace(/\\/g, '/').replace(/\.(tsx?|jsx?|mjs|cjs)$/, '');

const isEnvModule = (specifier: string): boolean => {
  const base = moduleBase(specifier);
  return base === 'runtime-process' || base.endsWith('/runtime-process')
    || base === 'runtime-flags' || base.endsWith('/runtime-flags');
};

const bindImports = (scope: Scope, source: ts.SourceFile): void => {
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause || statement.importClause.isTypeOnly) continue;
    const specifier = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : '';
    const clause = statement.importClause;
    if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const spec of clause.namedBindings.elements) {
      const imported = spec.propertyName?.text ?? spec.name.text;
      const local = spec.name.text;
      clearName(scope, local);
      if (spec.isTypeOnly) continue;
      if (imported === 'nodeProcess') scope.envRoot.add(local);
      if (imported === 'runtimeProcessEnv') scope.envValue.add(local);
      if (isEnvModule(specifier) && imported === 'ingressRejectMode') scope.policyFn.add(local);
      else if (flaggedEnvFn(imported)) scope.envFn.add(local);
      if (imported === 'Error') scope.errorAlias.add(local);
      else if (local === 'Error') scope.errorShadow.add(local);
    }
  }
};

const handlerIsSilent = (argument: ts.Expression, scope: Scope): boolean => {
  const target = unwrap(argument);
  if (isFunctionBody(target)) return silentBody(target.body);
  return ts.isIdentifier(target) && scope.silent.get(target.text) === true;
};

const isBareError = (node: ts.NewExpression | ts.CallExpression, scope: Scope): boolean =>
  isErrorValue(node.expression, scope);

const isExecutable = (
  node: ts.Node,
): node is ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration =>
  ts.isFunctionDeclaration(node)
  || ts.isFunctionExpression(node)
  || ts.isArrowFunction(node)
  || ts.isMethodDeclaration(node)
  || ts.isConstructorDeclaration(node)
  || ts.isGetAccessorDeclaration(node)
  || ts.isSetAccessorDeclaration(node);

export const scanSource = (file: string, text: string): TaxonomyFinding[] => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const findings: TaxonomyFinding[] = [];
  const inTransition = under(file, TRANSITION_ROOTS);
  const inRejectHandler = REJECT_HANDLERS.has(file);
  const report = (node: ts.Node, rule: TaxonomyRule): void => {
    findings.push({ file, line: lineOf(source, node), rule, fn: ownerName(node, source) });
  };
  const reportCall = (node: ts.CallExpression, scope: Scope): void => {
    const handler = rejectionArgument(node);
    if (handler && handlerIsSilent(handler, scope)) report(node, 'swallow-promise');
    const callee = unwrap(node.expression);
    if (!ts.isIdentifier(callee)) return;
    const indexes = scope.forward.get(callee.text);
    if (!indexes) return;
    for (const index of indexes) {
      const argument = node.arguments[index];
      if (argument && handlerIsSilent(argument, scope)) {
        report(node, 'swallow-promise');
        return;
      }
    }
  };
  const visit = (node: ts.Node, scope: Scope): void => {
    if (ts.isCallExpression(node)) reportCall(node, scope);
    if (
      inTransition
      && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && isEnvObjectExpr(node.expression, scope)
    ) report(node, 'process-env');
    if (inTransition && ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isIdentifier(callee)) {
        const name = callee.text;
        if (isPolicyFnName(name, scope) || isEnvFnName(name, scope)) report(node, 'process-env');
      }
    }
    if (
      inRejectHandler
      && (ts.isNewExpression(node) || ts.isCallExpression(node))
      && isBareError(node, scope)
    ) report(node, 'raw-reject-throw');
    if (isExecutable(node) && node.body) {
      const local = childScope(scope);
      const body = node.body;
      for (const parameter of node.parameters) {
        if (ts.isIdentifier(parameter.name)) clearName(local, parameter.name.text);
      }
      if (ts.isBlock(body)) {
        bindList(local, body.statements);
        for (const statement of body.statements) visit(statement, local);
      } else visit(body, local);
      return;
    }
    if (ts.isCatchClause(node)) {
      if (silentBlock(node.block)) report(node, 'empty-catch');
      const local = childScope(scope);
      const caught = node.variableDeclaration?.name;
      if (caught && ts.isIdentifier(caught)) clearName(local, caught.text);
      bindList(local, node.block.statements);
      for (const statement of node.block.statements) visit(statement, local);
      return;
    }
    if (ts.isBlock(node)) {
      const local = childScope(scope);
      bindList(local, node.statements);
      for (const statement of node.statements) visit(statement, local);
      return;
    }
    ts.forEachChild(node, child => visit(child, scope));
  };
  const root = emptyScope();
  bindImports(root, source);
  bindList(root, source.statements);
  for (const statement of source.statements) visit(statement, root);
  return findings;
};

export type TaxonomyScan = {
  scanned: number;
  findings: TaxonomyFinding[];
  unexplained: TaxonomyFinding[];
  stale: TaxonomyDebt[];
};

const sameSite = (finding: TaxonomyFinding, row: TaxonomyDebt): boolean =>
  finding.file === row.file && finding.fn === row.fn && finding.rule === row.rule;

export const classifyFindings = (findings: TaxonomyFinding[]): Pick<TaxonomyScan, 'unexplained' | 'stale'> => {
  const pool = findings.map(finding => ({ finding, used: false }));
  const stale: TaxonomyDebt[] = [];
  for (const row of [...TAXONOMY_BASELINE_DEBT, ...INTENTIONAL_POLICY_BOUNDARY]) {
    const hit = pool.find(entry => !entry.used && sameSite(entry.finding, row));
    if (hit) hit.used = true;
    else stale.push(row);
  }
  return { unexplained: pool.filter(entry => !entry.used).map(entry => entry.finding), stale };
};

export const scanRepository = (root: string): TaxonomyScan => {
  const files = SCAN_ROOTS.flatMap(directory => listFiles(join(root, directory)))
    .map(file => file.replaceAll('\\', '/').replace(`${root.replaceAll('\\', '/')}/`, ''));
  const findings = files.flatMap(file => scanSource(file, readFileSync(join(root, file), 'utf8')));
  return { scanned: files.length, findings, ...classifyFindings(findings) };
};

const formatFinding = (finding: TaxonomyFinding): string =>
  `${finding.file}:${finding.line} ${finding.rule} fn=${finding.fn}`;

const main = (): void => {
  const scan = scanRepository(process.cwd());
  if (scan.unexplained.length === 0 && scan.stale.length === 0) {
    console.log(
      `EXCEPTION_TAXONOMY_OK scanned=${scan.scanned} debt=${TAXONOMY_BASELINE_DEBT.length} boundary=${INTENTIONAL_POLICY_BOUNDARY.length}`,
    );
    return;
  }
  for (const finding of scan.unexplained) console.error(`UNEXPLAINED ${formatFinding(finding)}`);
  for (const row of scan.stale) console.error(`STALE_DEBT ${row.file} ${row.rule} fn=${row.fn}`);
  throw new Error(
    `EXCEPTION_TAXONOMY_FAILED unexplained=${scan.unexplained.length} stale=${scan.stale.length}`,
  );
};

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
