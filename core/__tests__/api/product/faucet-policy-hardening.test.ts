import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { enforceFaucetPolicy } from '../../../node/api/server/faucet/policy';

const makeRequest = (path: string, bodyObj: unknown): Request =>
  new Request(`https://node.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyObj),
  });

describe('faucet policy security hardening', () => {
  it('rejects truthy non-boolean operatorAuthorized values instead of bypassing policy', async () => {
    for (const fakeAuth of ['false', 'true', 1, {}, []]) {
      const res = await enforceFaucetPolicy(
        makeRequest('/api/faucet/erc20', { amount: '999999' }),
        fakeAuth as unknown as boolean,
        {},
      );
      assert.equal(res?.status, 404);
    }
  });

  it('allows strict boolean true operatorAuthorized', async () => {
    const res = await enforceFaucetPolicy(
      makeRequest('/api/faucet/erc20', { amount: '999999' }),
      true,
      {},
    );
    assert.equal(res, null);
  });

  it('rejects explicit null amount instead of defaulting to cap', async () => {
    const res = await enforceFaucetPolicy(
      makeRequest('/api/faucet/erc20', { amount: null }),
      false,
      { XLN_PUBLIC_FAUCET: '1' },
    );
    assert.equal(res?.status, 400);
  });

  it('bounds decimal length to prevent BigInt exponentiation DoS', async () => {
    const hugeFraction = `0.${'0'.repeat(50_000)}1`;
    const started = Date.now();
    const res = await enforceFaucetPolicy(
      makeRequest('/api/faucet/erc20', { amount: hugeFraction }),
      false,
      { XLN_PUBLIC_FAUCET: '1' },
    );
    const elapsedMs = Date.now() - started;
    assert.equal(res?.status, 400);
    assert.ok(elapsedMs < 500, `Expected fast rejection, took ${elapsedMs}ms`);
  });

  it('ignores prototype-inherited XLN_PUBLIC_FAUCET and cap env keys', async () => {
    const protoEnv = Object.create({ XLN_PUBLIC_FAUCET: '1', XLN_FAUCET_MAX_AMOUNT: '999999' });
    const res = await enforceFaucetPolicy(
      makeRequest('/api/faucet/erc20', { amount: '10' }),
      false,
      protoEnv,
    );
    assert.equal(res?.status, 404);
  });

  it('enforces exact caps for valid public faucet requests', async () => {
    const env = { XLN_PUBLIC_FAUCET: '1' };
    assert.equal(await enforceFaucetPolicy(makeRequest('/api/faucet/erc20', { amount: '100' }), false, env), null);
    assert.equal((await enforceFaucetPolicy(makeRequest('/api/faucet/erc20', { amount: '100.0001' }), false, env))?.status, 413);
    assert.equal(await enforceFaucetPolicy(makeRequest('/api/faucet/gas', {}), false, env), null);
  });
});
