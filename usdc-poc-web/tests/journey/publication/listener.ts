import assert from 'node:assert/strict';
import { freePort } from '../../../../core/__tests__/market/startup/usdc-session/fixture';
import { safeStringify } from '../../../../core/protocol/serialization';
import { networks } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/identities';
import type { Scope } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/authority';

// Run the actual Gateway listener in the controller process, with isolated
// Anvil endpoints. No authority flag, funded WAL or external RPC is used.
export async function localListener(scope: Scope) {
  const base = 'http://127.0.0.1:' + (await freePort());
  const saved = new Map<string, string | undefined>();
  assert(!process.argv.some(arg => arg.startsWith('--api-base') || arg.includes('authority-file')));
  assert(!Object.keys(process.env).some(key => key.startsWith('POC_')));
  for (const [leg, network] of [
    [scope.source, networks[0]],
    [scope.target, networks[1]],
  ] as const) {
    const url = new URL(leg.provider._getConnection().url);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(leg.chainId, network.chainId);
    saved.set(network.env, process.env[network.env]);
    process.env[network.env] = url.href;
  }
  function restore() {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  async function start() {
    process.argv.push('--api-base', base);
    try {
      return await import('../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway');
    } catch (error) {
      restore();
      throw error;
    } finally {
      process.argv.splice(-2);
    }
  }
  const { hostedPublication: gate, closeGateway } = await start();
  async function post(chainId: number, request: unknown, prefix = '') {
    const network = networks.find(n => n.chainId === chainId);
    assert(network);
    const response = await fetch(base + prefix + network.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      body: safeStringify(request),
      signal: AbortSignal.timeout(22000),
    });
    assert.equal(response.status, 200);
    return response;
  }
  async function blocked(chainId: number, request: unknown, prefix = '') {
    const result = await (await post(chainId, request, prefix)).json();
    const [reply] = Array.isArray(result) ? result : [result];
    assert.deepEqual(reply.error, { code: -32000, message: 'USDC_PREFLIGHT_RPC_REJECTED' });
  }
  const authority = { id: 881, jsonrpc: '2.0', method: 'xln_executionAuthority', params: [] };
  async function checkClosed() {
    for (const network of networks) {
      const read = { ...authority, method: 'eth_chainId' };
      assert.equal(Number((await (await post(network.chainId, read)).json()).result), network.chainId);
      await blocked(network.chainId, authority);
      await blocked(network.chainId, { ...authority, method: 'eth_sendRawTransaction', params: ['0x'] });
    }
  }
  async function checkRoutes(chainId: number, signed: unknown, digest: string) {
    assert.equal((await (await post(chainId, authority)).json()).result, digest);
    for (const prefix of ['/current', '/history']) {
      await blocked(chainId, authority, prefix);
      await blocked(chainId, signed, prefix);
    }
  }
  async function close() {
    try {
      await closeGateway();
    } finally {
      restore();
    }
  }
  return { gate, post, blocked, checkRoutes, checkClosed, close };
}
