/**
 * Reads the deployed stack's interface out of the solc AST: every external or public
 * function with its selector, NatSpec notice, authority checks and reachable events.
 * Pure: the caller supplies compiler output and source text.
 */

export type AstNode = { id?: number; nodeType?: string; name?: string; src?: string; [key: string]: unknown };
export type CompilerSources = Record<string, { ast: AstNode }>;
export type MethodIdentifiers = Record<string, string>;

export type StackFunction = {
  name: string;
  signature: string;
  abiSignature: string;
  selector: string;
  mutability: string;
  sourcePath: string;
  line: number | null;
  notice?: string;
  authority?: string[];
  events?: string[];
};

export type SourceDeclaration = { name: string; kind: string };

const PROJECT_PREFIX = 'project/';

const children = (value: unknown, visit: (node: AstNode) => void): void => {
  if (Array.isArray(value)) {
    for (const item of value) children(item, visit);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const node = value as AstNode;
  if (typeof node.nodeType === 'string') visit(node);
  for (const child of Object.values(node)) children(child, visit);
};

/** Depth-first visit of every AST node under `root`, `root` included. */
export const walk = children;

export const indexNodes = (sources: CompilerSources): Map<number, { node: AstNode; source: string }> => {
  const index = new Map<number, { node: AstNode; source: string }>();
  for (const [source, { ast }] of Object.entries(sources)) {
    walk(ast, node => {
      if (typeof node.id === 'number') index.set(node.id, { node, source });
    });
  }
  return index;
};

export const repoPath = (source: string): string =>
  source.startsWith(PROJECT_PREFIX) ? `jurisdictions/${source.slice(PROJECT_PREFIX.length)}` : source;

/** solc `src` offsets count UTF-8 bytes, so sources are addressed as bytes, never as JS strings. */
export type SourceBytes = (source: string) => Uint8Array;

const srcRange = (bytes: Uint8Array, src: string): [number, number] => {
  const [start, length] = src.split(':').map(Number);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start! < 0 || length! < 0 || start! + length! > bytes.length) {
    throw new Error(`STACK_INTERFACE_SRC_INVALID:${src}`);
  }
  return [start!, start! + length!];
};

export const lineOf = (bytes: Uint8Array, src: string): number => {
  const [start] = srcRange(bytes, src);
  let line = 1;
  for (let i = 0; i < start; i++) if (bytes[i] === 10) line++;
  return line;
};

const textOf = (bytes: Uint8Array, src: string): string => new TextDecoder().decode(bytes.subarray(...srcRange(bytes, src)));

const docText = (node: AstNode): string => {
  const documentation = node['documentation'] as { text?: string } | undefined | null;
  return typeof documentation?.text === 'string' ? documentation.text : '';
};

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The `@notice` paragraph of a NatSpec block, or nothing when the block has no such tag. */
export const noticeOf = (text: string): string | undefined => {
  const match = /@notice\s+([\s\S]*?)(?=\s@[a-z]+(?::[a-z-]+)?\s|$)/.exec(text);
  const notice = match ? collapse(match[1] ?? '') : '';
  return notice || undefined;
};

/** One sentence describing a contract: its `@notice`, `@title`, or the first line of an untagged block. */
export const summaryOf = (text: string): string | undefined => {
  const tagged = noticeOf(text) ?? (/@title\s+([^\n]*)/.exec(text)?.[1] ?? '').trim();
  const candidate = tagged || (text.includes('@') ? '' : collapse(text.split('\n').find(line => line.trim()) ?? ''));
  if (!candidate) return undefined;
  const sentence = /^.*?[.!?](?=\s|$)/.exec(candidate)?.[0] ?? candidate;
  return sentence;
};

const typeString = (node: AstNode): string => {
  const descriptions = node['typeDescriptions'] as { typeString?: string } | undefined;
  if (typeof descriptions?.typeString !== 'string') throw new Error(`STACK_INTERFACE_TYPE_MISSING:${String(node.name)}`);
  return descriptions.typeString
    .replace(/\b(?:struct|contract|enum) /g, '')
    .replace(/ (?:memory|calldata|storage pointer|storage ref)\b/g, '');
};

const parameterList = (list: unknown): string =>
  (((list as AstNode | undefined)?.['parameters'] as AstNode[] | undefined) ?? [])
    .map(parameter => [typeString(parameter), parameter.name].filter(Boolean).join(' '))
    .join(', ');

const displaySignature = (node: AstNode, abiSignature: string): string => {
  if (node.nodeType !== 'FunctionDefinition') return abiSignature;
  const returns = parameterList(node['returnParameters']);
  return `${String(node.name)}(${parameterList(node['parameters'])})${returns ? ` returns (${returns})` : ''}`;
};

const referenced = (expression: unknown): number | undefined => {
  const id = (expression as AstNode | undefined)?.['referencedDeclaration'];
  return typeof id === 'number' ? id : undefined;
};

const isMsgSender = (node: unknown): boolean => {
  const access = node as AstNode | undefined;
  return access?.nodeType === 'MemberAccess' && access['memberName'] === 'sender' &&
    (access['expression'] as AstNode | undefined)?.name === 'msg';
};

type Reach = { events: Set<string>; authority: Set<string> };
const HANKO = 'Hanko signature';

/**
 * Follows calls that execute at the same address (internal functions, modifiers, free
 * functions and linked-library functions) and records every emitted event plus the
 * authority evidence found on the way: a `msg.sender` comparison, or a Hanko verification
 * (a call to a `verify…Hanko…` function, or reaching `ecrecover`, which only the Hanko
 * verifier uses). Calls into other contracts are named but not entered: their code runs elsewhere.
 */
const reach = (
  root: AstNode,
  index: Map<number, { node: AstNode; source: string }>,
  sameAddress: (definition: AstNode) => boolean,
  sourceBytes: SourceBytes,
): Reach => {
  const result: Reach = { events: new Set(), authority: new Set() };
  const seen = new Set<number>();
  const enter = (definition: AstNode, source: string): void => {
    if (typeof definition.id !== 'number' || seen.has(definition.id)) return;
    seen.add(definition.id);
    walk([definition['modifiers'], definition['body']], node => {
      if (node.nodeType === 'ModifierInvocation') {
        const target = index.get(referenced(node['modifierName']) ?? -1);
        if (target?.node.nodeType === 'ModifierDefinition') enter(target.node, target.source);
      }
      if (node.nodeType === 'EmitStatement') {
        const event = index.get(referenced((node['eventCall'] as AstNode)['expression']) ?? -1);
        if (event?.node.name) result.events.add(event.node.name);
      }
      if (node.nodeType === 'BinaryOperation' && (node['operator'] === '==' || node['operator'] === '!=')) {
        const sides = [node['leftExpression'], node['rightExpression']] as AstNode[];
        const other = sides.find(side => !isMsgSender(side));
        if (sides.some(isMsgSender) && other?.src) {
          result.authority.add(`msg.sender: ${collapse(textOf(sourceBytes(source), other.src))}`);
        }
      }
      if (node.nodeType === 'FunctionCall') {
        if ((node['expression'] as AstNode | undefined)?.name === 'ecrecover') result.authority.add(HANKO);
        const target = index.get(referenced(node['expression']) ?? -1);
        if (target?.node.nodeType !== 'FunctionDefinition') return;
        if (/^_?verify\w*Hanko/.test(String(target.node.name))) result.authority.add(HANKO);
        if (sameAddress(target.node)) enter(target.node, target.source);
      }
    });
  };
  const origin = index.get(root.id ?? -1);
  if (origin?.node !== root) throw new Error(`STACK_INTERFACE_NODE_UNINDEXED:${String(root.name)}`);
  enter(root, origin.source);
  return result;
};

export type UnitInterface = {
  kind: string;
  sourcePath: string;
  line: number;
  summary?: string;
  functions: StackFunction[];
};

/**
 * @param sourceBytes returns the bytes of a project source; it is never asked for a dependency.
 */
export const describeUnit = (
  sources: CompilerSources,
  source: string,
  contractName: string,
  methodIdentifiers: MethodIdentifiers,
  sourceBytes: SourceBytes,
): UnitInterface => {
  const index = indexNodes(sources);
  const contract = ((sources[source]?.ast['nodes'] as AstNode[] | undefined) ?? [])
    .find(node => node.nodeType === 'ContractDefinition' && node.name === contractName);
  if (!contract?.src) throw new Error(`STACK_INTERFACE_CONTRACT_MISSING:${source}:${contractName}`);
  const bases = contract['linearizedBaseContracts'] as number[];
  const signatureOf = new Map(Object.entries(methodIdentifiers).map(([signature, selector]) => [selector, signature]));
  const isLibraryUnit = contract['contractKind'] === 'library';
  const sameAddress = (definition: AstNode): boolean => {
    const scope = index.get(definition['scope'] as number)?.node;
    return scope?.nodeType !== 'ContractDefinition' || scope['contractKind'] === 'library' || bases.includes(scope.id ?? -1);
  };
  const functions = new Map<string, StackFunction>();
  for (const baseId of bases) {
    const base = index.get(baseId);
    if (!base) throw new Error(`STACK_INTERFACE_BASE_MISSING:${contractName}:${baseId}`);
    for (const node of base.node['nodes'] as AstNode[]) {
      const selector = node['functionSelector'];
      if (typeof selector !== 'string' || functions.has(selector)) continue;
      if (node.nodeType === 'FunctionDefinition' && node['implemented'] !== true) continue;
      const abiSignature = signatureOf.get(selector);
      // A selector declared only in an interface base and never implemented is absent here.
      if (!abiSignature) continue;
      const isFunction = node.nodeType === 'FunctionDefinition';
      const mutability = isFunction ? String(node['stateMutability']) : 'view';
      const inProject = base.source.startsWith(PROJECT_PREFIX);
      const found = isFunction ? reach(node, index, sameAddress, sourceBytes) : { events: new Set<string>(), authority: new Set<string>() };
      const writes = mutability === 'nonpayable' || mutability === 'payable';
      const authority = writes && !isLibraryUnit ? [...found.authority].sort() : [];
      const events = [...found.events].sort();
      const notice = noticeOf(docText(node));
      functions.set(selector, {
        name: String(node.name),
        signature: displaySignature(node, abiSignature),
        abiSignature,
        selector: `0x${selector}`,
        mutability,
        sourcePath: repoPath(base.source),
        line: inProject ? lineOf(sourceBytes(base.source), String(node.src)) : null,
        ...(notice ? { notice } : {}),
        ...(authority.length ? { authority } : {}),
        ...(events.length ? { events } : {}),
      });
    }
  }
  const missing = [...signatureOf.keys()].filter(selector => !functions.has(selector));
  if (missing.length) throw new Error(`STACK_INTERFACE_SELECTOR_UNDESCRIBED:${contractName}:${missing.join(',')}`);
  const summary = summaryOf(docText(contract));
  return {
    kind: contract['abstract'] === true ? 'abstract contract' : String(contract['contractKind']),
    sourcePath: repoPath(source),
    line: lineOf(sourceBytes(source), contract.src),
    ...(summary ? { summary } : {}),
    functions: [...functions.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.selector < b.selector ? -1 : 1)),
  };
};

/** Project source files reachable through imports from `roots`, sorted. */
export const importClosure = (sources: CompilerSources, roots: readonly string[]): string[] => {
  const seen = new Set<string>();
  const visit = (source: string): void => {
    if (seen.has(source)) return;
    const entry = sources[source];
    if (!entry) throw new Error(`STACK_INTERFACE_SOURCE_MISSING:${source}`);
    seen.add(source);
    for (const node of entry.ast['nodes'] as AstNode[]) {
      if (node.nodeType === 'ImportDirective') visit(String(node['absolutePath']));
    }
  };
  roots.forEach(visit);
  return [...seen].sort();
};

export const declarationsOf = (ast: AstNode): SourceDeclaration[] =>
  (ast['nodes'] as AstNode[])
    .filter(node => node.nodeType === 'ContractDefinition')
    .map(node => ({
      name: String(node.name),
      kind: node['abstract'] === true ? 'abstract contract' : String(node['contractKind']),
    }));

/** Integer `MAX_*` constants declared in the given sources, by name. A name declared twice must agree. */
export const limitsOf = (sources: CompilerSources, paths: readonly string[]): Record<string, number> => {
  const limits = new Map<string, number>();
  for (const path of paths) {
    walk(sources[path]?.ast, node => {
      if (node.nodeType !== 'VariableDeclaration' || node['constant'] !== true || !/^MAX_[A-Z0-9_]+$/.test(String(node.name))) return;
      const literal = ((node['value'] as AstNode | undefined)?.['typeDescriptions'] as { typeString?: string } | undefined)?.typeString;
      const match = /^int_const (\d+)$/.exec(literal ?? '');
      if (!match) return;
      const value = Number(match[1]);
      if (!Number.isSafeInteger(value)) return;
      const name = String(node.name);
      if (limits.has(name) && limits.get(name) !== value) throw new Error(`STACK_INTERFACE_LIMIT_CONFLICT:${name}`);
      limits.set(name, value);
    });
  }
  return Object.fromEntries([...limits.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
};
