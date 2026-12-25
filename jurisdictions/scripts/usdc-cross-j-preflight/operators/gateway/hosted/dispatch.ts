import assert from 'node:assert/strict';
import { safeStringify } from '../../../../../../core/protocol/serialization';
import type { Scope } from './authority';

// Send once, with no redirects, retries or signer. A lost reply leaves the
// reserved nonce blocked until its WAL entry and canonical receipt are reconciled.
export async function broadcast(url: string, raw: string, hash: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    body: safeStringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }),
  });
  assert.equal(response.status, 200, 'Publication outcome unknown');
  const reply = await response.json();
  assert(
    reply?.jsonrpc === '2.0' && reply.id === 1 && reply.result === hash && !('error' in reply),
    'Publication hash not confirmed',
  );
  return hash;
}

export async function publicationUrls(scope: Scope, profile: 'sepolia' | 'anvil-backing') {
  const restricted = profile === 'sepolia';
  const urls = new Map<number, string>();
  for (const leg of [scope.source, scope.target]) {
    const url = new URL(leg.provider._getConnection().url);
    assert(!url.username && !url.password && !url.hash);
    if (url.protocol === 'http:' || !restricted) {
      assert.equal(url.hostname, '127.0.0.1');
      assert.match(await leg.provider.send('web3_clientVersion', []), /anvil/i);
    } else assert.equal(url.protocol, 'https:');
    assert.equal(Number(await leg.provider.send('eth_chainId', [])), leg.chainId);
    urls.set(leg.chainId, url.href);
  }
  assert.equal(urls.size, 2);
  return urls;
}
