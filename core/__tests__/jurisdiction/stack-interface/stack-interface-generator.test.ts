import { describe, expect, test } from 'bun:test';
import {
  describeUnit, importClosure, limitsOf, lineOf, noticeOf, summaryOf, type AstNode, type CompilerSources,
} from '../../../../jurisdictions/scripts/stack-interface/ast';
import { fitGasModel, parseGasPoints, predictGas } from '../../../../jurisdictions/scripts/stack-interface/fit';
import { parseGasReport } from '../../../../jurisdictions/scripts/stack-interface/measure';

const SOURCE = 'project/solidity/Vault.sol';
// "é" is two UTF-8 bytes: solc offsets count bytes, so the function below starts at byte 30.
const TEXT = '// café\ncontract Vault {\n  x\n  function pay() {}\n}\n';
const BYTES = new TextEncoder().encode(TEXT);
const at = (needle: string, length = needle.length): string => `${BYTES.indexOf(needle.charCodeAt(0), TEXT.indexOf(needle))}:${length}:0`;

const uint = (name: string): AstNode => ({ nodeType: 'VariableDeclaration', name, typeDescriptions: { typeString: 'uint256' } });
const identifier = (name: string, referencedDeclaration: number, src = '0:0:0'): AstNode =>
  ({ nodeType: 'Identifier', name, referencedDeclaration, src });
const call = (callee: AstNode): AstNode => ({ nodeType: 'FunctionCall', expression: callee, arguments: [] });
const fn = (id: number, name: string, scope: number, extra: Record<string, unknown>): AstNode => ({
  id, nodeType: 'FunctionDefinition', name, scope, implemented: true, kind: 'function', stateMutability: 'nonpayable',
  modifiers: [], parameters: { parameters: [] }, returnParameters: { parameters: [] }, src: '0:0:0', ...extra,
});

/** contract Vault { pay() onlyOwner -> _move() emits Moved, then Registry.verifyOwnerHanko() on another contract }. */
const sources = (): CompilerSources => ({
  [SOURCE]: {
    ast: {
      id: 1, nodeType: 'SourceUnit', nodes: [
        { nodeType: 'ImportDirective', absolutePath: 'project/solidity/Registry.sol' },
        {
          id: 10, nodeType: 'ContractDefinition', name: 'Vault', contractKind: 'contract', abstract: false,
          linearizedBaseContracts: [10], src: at('contract Vault'),
          documentation: { text: '@title Vault\n @notice Holds reserves. Second sentence.\n @dev internal note' },
          nodes: [
            { id: 11, nodeType: 'EventDefinition', name: 'Moved' },
            { id: 12, nodeType: 'VariableDeclaration', name: 'MAX_ITEMS', constant: true, value: { typeDescriptions: { typeString: 'int_const 64' } } },
            { id: 13, nodeType: 'VariableDeclaration', name: 'owner', visibility: 'public', functionSelector: '8da5cb5b', src: at('x', 1) },
            {
              id: 14, nodeType: 'ModifierDefinition', name: 'onlyOwner', body: {
                nodeType: 'Block', statements: [{
                  nodeType: 'BinaryOperation', operator: '!=',
                  leftExpression: { nodeType: 'MemberAccess', memberName: 'sender', expression: { nodeType: 'Identifier', name: 'msg' } },
                  rightExpression: identifier('x', 13, at('x', 1)),
                }],
              },
            },
            fn(15, '_move', 10, {
              visibility: 'internal',
              body: { nodeType: 'Block', statements: [{ nodeType: 'EmitStatement', eventCall: call(identifier('Moved', 11)) }] },
            }),
            fn(16, 'pay', 10, {
              visibility: 'external', functionSelector: '1b9265b8', src: at('function pay'),
              documentation: { text: '@notice Pays\n   the caller.\n @param amount ignored' },
              parameters: { parameters: [uint('amount')] }, returnParameters: { parameters: [uint('')] },
              modifiers: [{ nodeType: 'ModifierInvocation', modifierName: identifier('onlyOwner', 14) }],
              body: { nodeType: 'Block', statements: [call(identifier('_move', 15)), call(identifier('verifyOwnerHanko', 21))] },
            }),
          ],
        },
      ],
    },
  },
  'project/solidity/Registry.sol': {
    ast: {
      id: 2, nodeType: 'SourceUnit', nodes: [{
        id: 20, nodeType: 'ContractDefinition', name: 'Registry', contractKind: 'contract', linearizedBaseContracts: [20], src: '0:0:1',
        nodes: [
          { id: 22, nodeType: 'EventDefinition', name: 'ElsewhereOnly' },
          fn(21, 'verifyOwnerHanko', 20, {
            visibility: 'external',
            body: { nodeType: 'Block', statements: [{ nodeType: 'EmitStatement', eventCall: call(identifier('ElsewhereOnly', 22)) }] },
          }),
        ],
      }],
    },
  },
});

describe('stack interface AST reader', () => {
  test('describes a function from the AST: byte-exact line, notice, authority and same-address events', () => {
    const unit = describeUnit(sources(), SOURCE, 'Vault', { 'pay(uint256)': '1b9265b8', 'owner()': '8da5cb5b' }, () => BYTES);
    expect(unit.kind).toBe('contract');
    expect(unit.line).toBe(2);
    expect(unit.summary).toBe('Holds reserves.');
    expect(unit.functions).toEqual([
      { name: 'owner', signature: 'owner()', abiSignature: 'owner()', selector: '0x8da5cb5b', mutability: 'view', sourcePath: 'jurisdictions/solidity/Vault.sol', line: 3 },
      {
        name: 'pay', signature: 'pay(uint256 amount) returns (uint256)', abiSignature: 'pay(uint256)', selector: '0x1b9265b8',
        mutability: 'nonpayable', sourcePath: 'jurisdictions/solidity/Vault.sol', line: 4, notice: 'Pays the caller.',
        // The other contract's event is not Vault's: the call is named as a Hanko check but never entered.
        authority: ['Hanko signature', 'msg.sender: x'], events: ['Moved'],
      },
    ]);
  });

  test('refuses a selector the AST does not explain', () => {
    expect(() => describeUnit(sources(), SOURCE, 'Vault', { 'ghost()': 'deadbeef' }, () => BYTES)).toThrow('STACK_INTERFACE_SELECTOR_UNDESCRIBED');
  });

  test('counts lines in bytes, reads NatSpec tags and collects limits and imports', () => {
    expect(lineOf(BYTES, `${BYTES.length - 2}:0:0`)).toBe(5);
    expect(() => lineOf(BYTES, `${BYTES.length + 1}:0:0`)).toThrow('STACK_INTERFACE_SRC_INVALID');
    expect(noticeOf('@dev only a dev note')).toBeUndefined();
    expect(summaryOf(' Court.sol - Library for accounts\n More prose')).toBe('Court.sol - Library for accounts');
    expect(summaryOf('@dev tagged but no notice')).toBeUndefined();
    expect(limitsOf(sources(), [SOURCE])).toEqual({ MAX_ITEMS: 64 });
    expect(importClosure(sources(), [SOURCE])).toEqual(['project/solidity/Registry.sol', SOURCE]);
  });
});

describe('gas model fit', () => {
  const groups = [{ key: 'reserve', members: ['transfers'] }];
  const gasOf = (params: Record<string, number>): number =>
    100_000 + 10_000 * (params['signers'] ?? 0) + 30_000 * (params['transfers'] ?? 0) + ((params['transfers'] ?? 0) > 0 ? 17_000 : 0);
  const line = (params: string, extra = 0): string => {
    const parsed = Object.fromEntries(params.split(',').map(pair => pair.split('=')).map(([key, value]) => [key!, Number(value)]));
    return `GAS|Vault.pay|${params}|${gasOf(parsed) + extra}`;
  };

  test('parses logged points and recovers base, per-item and one-time gas exactly', () => {
    const points = parseGasPoints([
      'unrelated log', line('signers=1'), line('signers=2'), line('signers=1,transfers=1'), line('signers=1,transfers=8'),
      line('signers=3,transfers=4'), line('validation=1,signers=2,transfers=5', 4_000),
    ]).get('Vault.pay')!;
    expect(points).toHaveLength(6);
    expect(points[5]).toEqual({ params: { signers: 2, transfers: 5 }, gas: 291_000, validation: true });
    const fit = fitGasModel(points, ['signers', 'transfers'], groups);
    expect(fit.base).toBe(100_000);
    expect(fit.perItem).toEqual({ signers: 10_000, transfers: 30_000 });
    expect(fit.oneTime).toEqual({ reserve: 17_000 });
    expect(fit.measuredRange).toEqual({ signers: { min: 1, max: 3 }, transfers: { min: 1, max: 8 } });
    // Only the validation point is off: 4,000 of 291,000.
    expect(fit.maxRelativeError).toBe(0.013746);
    expect(fit.validationMaxRelativeError).toBe(0.013746);
    expect(predictGas(fit, groups, { signers: 1 })).toBe(110_000);
  });

  test('rejects malformed points and designs that cannot separate parameters', () => {
    expect(() => parseGasPoints(['GAS|Vault.pay|signers=x|1'])).toThrow('GAS_POINT_PARAM_INVALID');
    expect(() => parseGasPoints(['GAS|Vault.pay|signers=1'])).toThrow('GAS_POINT_MALFORMED');
    // Every point has exactly one transfer, so the one-time cost cannot be told from the base.
    const collinear = parseGasPoints([line('signers=1,transfers=1'), line('signers=2,transfers=1'), line('signers=3,transfers=1')]).get('Vault.pay')!;
    expect(() => fitGasModel(collinear, ['signers', 'transfers'], groups)).toThrow('GAS_MODEL_SINGULAR');
    expect(() => fitGasModel(collinear, ['signers'], [])).toThrow('GAS_MODEL_PARAM_UNDECLARED:transfers');
  });
});

describe('forge gas report reader', () => {
  test('keeps min, median, max and calls and rejects an inconsistent entry', () => {
    const entry = (stats: Record<string, number>) => [{ contract: 'solidity/Vault.sol:Vault', deployment: { gas: 500_000, size: 100 }, functions: { 'pay(uint256)': stats } }];
    expect(parseGasReport(entry({ calls: 3, min: 10, mean: 15, median: 12, max: 30 }))).toEqual({
      functions: { 'solidity/Vault.sol:Vault': { 'pay(uint256)': { min: 10, median: 12, max: 30, calls: 3 } } },
      deployments: { 'solidity/Vault.sol:Vault': 500_000 },
    });
    expect(() => parseGasReport(entry({ calls: 3, min: 40, mean: 15, median: 12, max: 30 }))).toThrow('STACK_GAS_REPORT_ENTRY_INVALID');
    expect(() => parseGasReport({})).toThrow('STACK_GAS_REPORT_INVALID');
  });
});
