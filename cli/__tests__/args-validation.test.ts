import { describe, expect, test } from 'bun:test';
import { flagBool, flagNumber, flagString, parseArgs } from '../lib/args';

describe('cli args flagNumber and prototype-pollution guards', () => {
  test('flagNumber rejects empty and whitespace-only strings instead of coercing to 0', () => {
    expect(() => flagNumber({ token: '' }, 'token', 1)).toThrow('Invalid --token');
    expect(() => flagNumber({ token: '   ' }, 'token', 1)).toThrow('Invalid --token');
    expect(flagNumber({ token: ' 42 ' }, 'token', 1)).toBe(42);
    expect(flagNumber({}, 'token', 1)).toBe(1);
  });

  test('parseArgs uses null-prototype flags and ignores prototype-polluting keys', () => {
    const parsed = parseArgs([
      'bun',
      'xln',
      'pay',
      '--__proto__',
      'polluted',
      '--constructor',
      'evil',
      '--prototype',
      'bad',
      '--token',
      '2',
    ]);
    expect(Object.getPrototypeOf(parsed.flags)).toBeNull();
    expect(parsed.flags['__proto__']).toBeUndefined();
    expect(parsed.flags['constructor']).toBeUndefined();
    expect(parsed.flags['prototype']).toBeUndefined();
    expect(flagNumber(parsed.flags, 'token', 1)).toBe(2);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  test('flag accessors ignore inherited prototype properties on plain flag objects', () => {
    const plain = Object.create({ mode: 'inherited', verbose: true, port: '9999' }) as Record<
      string,
      string | boolean
    >;
    expect(flagString(plain, 'mode', 'default')).toBe('default');
    expect(flagBool(plain, 'verbose')).toBe(false);
    expect(flagNumber(plain, 'port', 8080)).toBe(8080);
  });
});
