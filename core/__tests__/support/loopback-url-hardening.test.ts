import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isLoopbackUrl,
  normalizeLoopbackUrl,
  toPublicRpcUrl,
} from '../../support/net/loopback-url';

describe('loopback-url security hardening', () => {
  it('detects full 127.0.0.0/8, IPv4-mapped IPv6, ::, trailing-dot, and *.localhost loopback hosts', () => {
    for (const url of [
      'http://localhost:8545',
      'http://localhost.:8545',
      'http://rpc.localhost:8545',
      'http://127.0.0.1:8545',
      'http://127.0.0.2:8545',
      'http://127.255.255.254:8545',
      'http://127.1:8545',
      'http://0.0.0.0:8545',
      'http://[::1]:8545',
      'http://[::]:8545',
      'http://[::ffff:127.0.0.1]:8545',
      'http://[::ffff:127.0.0.2]:8545',
      'ws://[::ffff:0.0.0.0]:8546',
    ]) {
      assert.equal(isLoopbackUrl(url), true, `expected loopback: ${url}`);
    }

    for (const url of [
      'https://rpc.example.com',
      'https://128.0.0.1:8545',
      'https://notlocalhost.example.com',
      'https://192.168.1.10:8545',
    ]) {
      assert.equal(isLoopbackUrl(url), false, `expected non-loopback: ${url}`);
    }
  });

  it('handles non-string, Symbol, and null-prototype inputs without throwing', () => {
    for (const bad of [null, undefined, 123, {}, Symbol('u'), Object.create(null)]) {
      assert.equal(isLoopbackUrl(bad as unknown as string), false);
      assert.equal(normalizeLoopbackUrl(bad as unknown as string), '');
      assert.equal(toPublicRpcUrl(bad as unknown as string), '/rpc');
    }
  });

  it('normalizes loopback hosts including unbracketed IPv6 preferredHost', () => {
    assert.equal(normalizeLoopbackUrl('http://127.0.0.2:8545/rpc', 'localhost'), 'http://localhost:8545/rpc');
    assert.equal(normalizeLoopbackUrl('http://127.0.0.1:8545/rpc', '::1'), 'http://[::1]:8545/rpc');
    assert.equal(
      normalizeLoopbackUrl('http://127.0.0.1:8545/rpc', Symbol('h') as unknown as string),
      'http://localhost:8545/rpc',
    );
    assert.equal(
      normalizeLoopbackUrl('https://rpc.example.com/v1', 'localhost'),
      'https://rpc.example.com/v1',
    );
  });

  it('blocks protocol-relative open redirects, non-http/ws schemes, and loopback URLs in toPublicRpcUrl', () => {
    assert.equal(toPublicRpcUrl('//evil.example/rpc'), '/rpc');
    assert.equal(toPublicRpcUrl('/\\evil.example/rpc'), '/rpc');
    assert.equal(toPublicRpcUrl('javascript:alert(1)'), '/rpc');
    assert.equal(toPublicRpcUrl('file:///etc/passwd'), '/rpc');
    assert.equal(toPublicRpcUrl('data:text/plain,hi'), '/rpc');
    assert.equal(toPublicRpcUrl('http://127.0.0.2:8545'), '/rpc');
    assert.equal(toPublicRpcUrl('http://[::ffff:127.0.0.1]:8545'), '/rpc');
    assert.equal(toPublicRpcUrl('/custom/rpc'), '/custom/rpc');
    assert.equal(toPublicRpcUrl('https://rpc.example.com/v1'), 'https://rpc.example.com/v1');
    assert.equal(toPublicRpcUrl('wss://ws.example.com/rpc'), 'wss://ws.example.com/rpc');
  });
});
