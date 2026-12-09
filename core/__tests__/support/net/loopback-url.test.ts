import { describe, expect, test } from 'bun:test';

import { isLoopbackUrl, normalizeLoopbackUrl, toPublicRpcUrl } from '../../../support/net/loopback-url';

describe('loopback-url', () => {
  test('recognizes full 127.0.0.0/8, IPv6 :: / ::1, IPv4-mapped IPv6 loopback, and *.localhost', () => {
    for (const url of [
      'http://localhost:8545',
      'http://localhost.:8545',
      'http://rpc.localhost:8545',
      'http://127.0.0.1:8545',
      'http://127.0.0.2:8545',
      'http://127.255.255.254:8545',
      'http://0.0.0.0:8545',
      'http://[::1]:8545',
      'http://[::]:8545',
      'http://[::ffff:127.0.0.1]:8545',
    ]) {
      expect(isLoopbackUrl(url)).toBe(true);
      expect(toPublicRpcUrl(url)).toBe('/rpc');
      expect(normalizeLoopbackUrl(url)).toBe('http://localhost:8545/');
    }
  });

  test('preserves public non-loopback URLs', () => {
    for (const url of ['https://rpc.example.com/v1', 'http://128.0.0.1:8545', 'http://10.0.0.1:8545']) {
      expect(isLoopbackUrl(url)).toBe(false);
      expect(toPublicRpcUrl(url)).toBe(url);
    }
  });
});
