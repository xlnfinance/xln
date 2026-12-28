import { describe, expect, test } from 'bun:test';
import { parseArgs, flagNumber, flagString } from '../../lib/args';
import { parseAmount } from '../../lib/presentation/tokens';
import { createEmptyEnv } from '../../../core/runtime';
import { createJReplica } from '../../../core/scenarios/harness/boot';
import { assertNoSecretArgv, lendingOperation } from '../../commands/index';

describe('cli args', () => {
  test('lending examples parse before opening a session', () => {
    const lend = (...args: string[]) => lendingOperation(parseArgs(['bun', 'xln', 'lend', ...args]));
    for (const op of ['offer', 'borrow']) {
      const options = ['--term', '1h', '--rate', '2', '--token', '3'];
      const named = lend(op, '--hub', 'bank', '--amount', '5', ...options);
      expect(named).toMatchObject({ op: 'lend', lendOp: op, hubEntityId: 'bank', amountText: '5', term: '1h', rate: '2', tokenId: 3 });
      expect(lend(op, 'bank', '5', ...options)).toEqual(named);
      expect(() => lend(op, ...options)).toThrow('requires --hub');
      expect(() => lend(op, '--hub', 'bank', ...options)).toThrow('requires --amount');
    }
    for (const op of ['close', 'repay']) expect(lend(op, '--hub', 'bank')).toMatchObject({ lendOp: op, hubEntityId: 'bank' });
    expect(lend('state', '--hub', 'bank')).toEqual({ op: 'lend-state', hubEntityId: 'bank', tokenId: 1 });
  });

  test('parses command positionals and flags', () => {
    const parsed = parseArgs(['bun', 'xln', 'pay', '0xabc', '1.5', '--token', '2', '--mode', 'instant']);
    expect(parsed.command).toBe('pay');
    expect(parsed.positionals).toEqual(['0xabc', '1.5']);
    expect(flagString(parsed.flags, 'mode')).toBe('instant');
    expect(flagNumber(parsed.flags, 'token', 1)).toBe(2);
  });

  test('bare xln has null command', () => {
    expect(parseArgs(['bun', 'xln']).command).toBeNull();
  });

  test('rejects every retired secret argv form before parsing', () => {
    for (const arg of ['--passphrase', '--passphrase=secret', '-p', '-p=secret', '--mnemonic', '--mnemonic=words', '--bv-pass=secret']) {
      expect(() => assertNoSecretArgv(['bun', 'xln', 'onboard', arg])).toThrow('CLI_SECRET_ARG_FORBIDDEN');
    }
    expect(() => assertNoSecretArgv(['bun', 'xln', 'onboard', '--name', 'alice'])).not.toThrow();
  });
});

describe('parseAmount', () => {
  const env = createEmptyEnv('cli-amounts');
  createJReplica(env, 'Net', `0x${'11'.repeat(20)}`).tokenRegistry = [
    { symbol: 'USDT', name: 'Tether', address: `0x${'22'.repeat(20)}`, decimals: 6, tokenId: 1, tokenType: 0, externalTokenId: 0n },
  ];
  const parse = (raw: string, tokenId: number) => parseAmount({ env, jurisdictionName: 'Net' }, raw, tokenId);

  test('parses integer and decimal against token decimals', () => {
    expect(parse('100n', 1)).toBe(100n);
    expect(parse('1', 1)).toBe(parse('1.0', 1));
    expect(parse('1', 1)).toBe(1_000_000n);
  });

  test('rejects fractional precision that cannot be represented exactly', () => {
    expect(() => parse('1.0000001', 1)).toThrow();
    expect(() => parse('1.2n', 1)).toThrow('Invalid amount');
    expect(() => parse('1', 2)).toThrow('Token #2 is not listed on Net');
  });
});
