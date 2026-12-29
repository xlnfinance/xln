import { expect, type Page } from '@playwright/test';
import { JsonRpcProvider } from 'ethers';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { ERC20Mock__factory } from '../../jurisdictions/typechain-types/factories/ERC20Mock__factory';
import { computeAccountKey } from '../../core/jurisdiction/adapter/events/contract-codec';
import { decodeInt512 } from '../../core/protocol/crypto/abi-money';
import { deriveE2EShardPorts } from '../../core/scripts/e2e/harness/e2e-isolated-runtime';
import { LOCAL_TEST_STACK_BASES } from '../../core/scripts/e2e/harness/local-test-port-lease';

export function privateChain(baseURL: string | undefined, chainId: 31337 | 31338 = 31337): JsonRpcProvider {
  const isolated = process.env['E2E_ISOLATED_STACK'] === '1';
  const primary = chainId === 31337;
  const rpc = isolated
    ? process.env[primary ? 'E2E_ANVIL_RPC' : 'E2E_ANVIL_RPC2']
    : process.env[primary ? 'XLN_UI_DISPUTE_PRIVATE_RPC' : 'XLN_UI_DISPUTE_PRIVATE_SECONDARY_RPC'];
  const origin = process.env[isolated ? 'E2E_BASE_URL' : 'XLN_UI_DISPUTE_PRIVATE_ORIGIN'];
  if (!rpc || !origin || baseURL !== origin) throw new Error('DISPUTE_ISOLATED_STAND_REQUIRED');
  // The wallet gate serves the page from loopback. The parallel runner also leases a preview and an API port.
  const matches = LOCAL_TEST_STACK_BASES.some(base => {
    const ports = deriveE2EShardPorts(base, 0);
    if (rpc !== `http://127.0.0.1:${primary ? ports.rpc : ports.rpc2}`) return false;
    if (!isolated) return origin === `http://127.0.0.1:${base + 2}`;
    return origin === `http://localhost:${ports.web}`
      && process.env['E2E_API_BASE_URL'] === `http://127.0.0.1:${ports.api}`;
  });
  if (!matches) throw new Error('DISPUTE_PRIVATE_CLOCK_ENDPOINT_INVALID');
  return new JsonRpcProvider(rpc, chainId, { staticNetwork: true, cacheTimeout: -1 });
}

type Depository = ReturnType<typeof Depository__factory.connect>;
export async function externalUsdc(contract: Depository, owner: string, provider: JsonRpcProvider): Promise<bigint> {
  const token = await contract._tokens(1);
  if (token.tokenType !== 0n) throw new Error('DISPUTE_USDC_MUST_BE_ERC20');
  return ERC20Mock__factory.connect(token.contractAddress, provider).balanceOf(owner);
}

export async function chainMoney(contract: Depository, owner: string, hub: string) {
  const key = computeAccountKey(owner, hub);
  const [reserve, peerReserve, collateral, account] = await Promise.all([
    contract._reserves(owner, 1),
    contract._reserves(hub, 1),
    contract._collaterals(key, 1),
    contract._accounts(key),
  ]);
  return {
    reserve: reserve.toString(),
    peerReserve: peerReserve.toString(),
    collateral: collateral.collateral.toString(),
    ondelta: decodeInt512(collateral.ondelta).toString(),
    nonce: account.nonce.toString(),
    disputeHash: account.disputeHash,
    timeout: Number(account.disputeTimeout),
  };
}

/** Advance the private chain and the wallet's wall clock together. The page must run on an installed clock. */
export async function passDisputeDeadline(page: Page, provider: JsonRpcProvider, disputeTimeout: number) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const deadline = disputeTimeout + 1;
  await provider.send('evm_setNextBlockTimestamp', [deadline]);
  await provider.send('evm_mine', []);
  const block = await provider.getBlock('latest');
  if (!block) throw new Error('Private deadline block unavailable');
  expect(block.timestamp).toBeGreaterThan(disputeTimeout);
  const beforeClock = await page.evaluate(() => Date.now());
  let afterClock: number;
  try {
    await page.clock.fastForward(deadline * 1000 - beforeClock);
    afterClock = await page.evaluate(() => Date.now());
    expect(afterClock).toBeGreaterThanOrEqual(deadline * 1000);
  } finally {
    await page.clock.resume();
  }
  return { deadline, block, beforeClock, afterClock };
}
