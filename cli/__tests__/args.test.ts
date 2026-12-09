import { describe, expect, test } from 'bun:test';
import { parseArgs, flagBool, flagNumber, flagString } from '../lib/args';
import { parseHumanAmount } from '../lib/presentation/format';
import { assertNoSecretArgv } from '../commands/index';

describe('cli args', () => {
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

  test('flagNumber rejects empty and whitespace-only strings', () => {
    const empty = parseArgs(['bun', 'xln', 'pay', '--token', '']);
    const spaces = parseArgs(['bun', 'xln', 'pay', '--port', '   ']);
    expect(() => flagNumber(empty.flags, 'token', 1)).toThrow('Invalid --token:');
    expect(() => flagNumber(spaces.flags, 'port', 8080)).toThrow('Invalid --port:');
    expect(flagNumber({ token: '0' }, 'token', 1)).toBe(0);
  });

  test('parseArgs uses null-prototype flags and ignores prototype-polluting keys', () => {
    const parsed = parseArgs(['bun', 'xln', 'pay', '--__proto__', 'polluted', '--constructor', 'bad', '--prototype', 'bad', '--mode', 'fast']);
    expect(Object.getPrototypeOf(parsed.flags)).toBeNull();
    expect(flagString(parsed.flags, '__proto__')).toBeUndefined();
    expect(flagString(parsed.flags, 'constructor')).toBeUndefined();
    expect(flagString(parsed.flags, 'prototype')).toBeUndefined();
    expect(flagString(parsed.flags, 'mode')).toBe('fast');
    const plain: Record<string, string | boolean> = {};
    expect(flagString(plain, 'toString', 'fallback')).toBe('fallback');
    expect(flagBool(plain, 'toString')).toBe(false);
    expect(flagNumber(plain, 'toString', 7)).toBe(7);
  });


  test('rejects every retired secret argv form before parsing', () => {
    for (const arg of ['--passphrase', '--passphrase=secret', '-p', '-p=secret', '--mnemonic', '--mnemonic=words', '--bv-pass=secret']) {
      expect(() => assertNoSecretArgv(['bun', 'xln', 'onboard', arg])).toThrow('CLI_SECRET_ARG_FORBIDDEN');
    }
    expect(() => assertNoSecretArgv(['bun', 'xln', 'onboard', '--name', 'alice'])).not.toThrow();
  });
});

describe('parseHumanAmount', () => {
  test('parses integer and decimal against token decimals', () => {
    expect(parseHumanAmount('100n', 1)).toBe(100n);
    expect(parseHumanAmount('1', 1)).toBe(parseHumanAmount('1.0', 1));
    expect(parseHumanAmount('1', 1)).toBeGreaterThan(1n);
  });

  test('rejects fractional precision that cannot be represented exactly', () => {
    expect(() => parseHumanAmount('1.0000001', 1)).toThrow();
    expect(() => parseHumanAmount('1.2n', 1)).toThrow('Invalid amount');
  });
});
