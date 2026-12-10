import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { requiresLocalNodeOperator } from '../../../node/api/server/control/node-http-access';

describe('requiresLocalNodeOperator hardening', () => {
  it('preserves public and private route classification for canonical URLs', () => {
    const privatePaths = [
      '/api/info',
      '/api/account/status',
      '/api/hub/account-status',
      '/api/health/full',
      '/api/health?full=1',
      '/api/reset',
      '/api/runtime-import',
      '/api/stack-manager/status',
      '/api/control/p2p/stop',
      '/api/debug/activity',
    ];
    for (const path of privatePaths) {
      assert.equal(requiresLocalNodeOperator(new URL(`http://node${path}`)), true, path);
    }

    const publicPaths = ['/api/health', '/api/health?full=0', '/api/tokens', '/api/faucet/offchain'];
    for (const path of publicPaths) {
      assert.equal(requiresLocalNodeOperator(new URL(`http://node${path}`)), false, path);
    }
  });

  it('blocks trailing-slash, bare-prefix, duplicate-slash, dot-segment, and case-folding bypasses', () => {
    const bypassAttempts = [
      '/api/info/',
      '/api/reset/',
      '/api/health/full/',
      '/api/control',
      '/api/control/',
      '/api/debug',
      '/api/debug/',
      '//api/reset',
      '/api//info',
      '/api/./reset',
      '/api/public/../reset',
      '/api/public/../control/stop',
      '/API/RESET',
      '/api/Control/p2p/stop',
      '/api/DEBUG/activity',
    ];
    for (const path of bypassAttempts) {
      assert.equal(requiresLocalNodeOperator(new URL(`http://node${path}`)), true, path);
    }
  });

  it('blocks percent-encoded, double-encoded, and backslash path traversal bypasses', () => {
    const encodedAttempts = [
      '/api/%72eset',
      '/api/%2572eset',
      '/api/control%2fstop',
      '/api/public/%2e%2e/reset',
      '/api/debug%5cactivity',
      '/api/info%00',
      '/api/%ZZinvalid',
    ];
    for (const path of encodedAttempts) {
      assert.equal(requiresLocalNodeOperator(new URL(`http://node${path}`)), true, path);
    }
  });

  it('blocks HTTP parameter pollution and trailing-slash bypasses on /api/health?full=1', () => {
    assert.equal(requiresLocalNodeOperator(new URL('http://node/api/health?full=0&full=1')), true);
    assert.equal(requiresLocalNodeOperator(new URL('http://node/api/health/?full=1')), true);
    assert.equal(requiresLocalNodeOperator(new URL('http://node/api/health?FULL=1')), true);
    assert.equal(requiresLocalNodeOperator(new URL('http://node/api/health?full=%201%20')), true);
  });

  it('fails closed on null, non-URL, or malformed URL objects', () => {
    assert.equal(requiresLocalNodeOperator(null as unknown as URL), true);
    assert.equal(requiresLocalNodeOperator(undefined as unknown as URL), true);
    assert.equal(requiresLocalNodeOperator({ pathname: '' } as unknown as URL), true);
    assert.equal(
      requiresLocalNodeOperator({ pathname: '/api/health', searchParams: null } as unknown as URL),
      true,
    );
  });
});
