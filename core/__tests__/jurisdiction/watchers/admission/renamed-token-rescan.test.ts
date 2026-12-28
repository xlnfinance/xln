import { afterEach, expect, spyOn, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { ethers } from 'ethers';

import { deriveSignerAddressSync, getSignerPrivateKey } from '../../../../account/crypto';
import { generateLazyEntityId } from '../../../../entity/factory';
import { createJAdapter, type JAdapter } from '../../../../jurisdiction/adapter';
import { createEmptyEnv } from '../../../../runtime';
import { attachLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import { createTestEntityImportRuntimeTx } from '../../../../qa/entity-creation-fixture';
import { createJReplica, createJurisdictionConfig } from '../../../../scenarios/harness/boot';
import { commitRuntimeInput, ensureSignerKeysFromSeed, processJEvents, setScenarioStorageEnabled } from '../../../../scenarios/harness/helpers';
import { startLocalChain } from '../../../helpers/jurisdiction/local-chain';

const CHAIN_ID = 31_337;
const NAME = 'Renamed Token';

let anvil: ChildProcess | null = null;
let adapter: JAdapter | null = null;
afterEach(async () => {
  await adapter?.stopWatchingAndWait();
  await adapter?.close();
  anvil?.kill('SIGKILL');
  adapter = null;
  anvil = null;
});

/** OpenZeppelin ERC20 keeps `_symbol` in slot 4: the state after an issuer has upgraded the token and renamed it. */
const renameToken = async (provider: ethers.JsonRpcProvider, token: string, symbol: string): Promise<void> => {
  const text = ethers.toUtf8Bytes(symbol);
  const word = new Uint8Array(32);
  word.set(text);
  word[31] = text.length * 2;
  await provider.send('anvil_setStorageAt', [token, ethers.toBeHex(4, 32), ethers.hexlify(word)]);
  await provider.send('evm_mine', []);
};

// Real chain, real watcher. The second Entity makes the watcher read the history of the network again.
test.each([['keeps its symbol', null], ['has changed its symbol', 'USDC2']] as const)(
  'a second Entity can be added after a listed token %s', async (_label, renamedTo) => {
    const chain = await startLocalChain(CHAIN_ID);
    anvil = chain.process;
    const { rpcUrl } = chain;
    adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, watchPollMs: 100 });
    await adapter.deployStack();
    const provider = adapter.provider as ethers.JsonRpcProvider;

    const seed = `renamed-token-${renamedTo ?? 'same'}`;
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.state.timestamp = 1;
    setScenarioStorageEnabled(env, false);
    ensureSignerKeysFromSeed(env, ['2', '3'], seed);
    const jReplica = createJReplica(env, NAME, adapter.addresses.depository);
    jReplica.chainId = CHAIN_ID;
    jReplica.watcherConfirmationDepth = 0;
    jReplica.rpcs = [rpcUrl];
    jReplica.contracts = { ...adapter.addresses };
    attachLiveJAdapter(env, NAME, adapter);
    const jurisdiction = createJurisdictionConfig(NAME, adapter.addresses.depository, adapter.addresses.entityRegistry, rpcUrl, CHAIN_ID);

    const parties = ['2', '3'].map(slot => {
      const signerId = deriveSignerAddressSync(seed, slot).toLowerCase();
      const key = ethers.hexlify(getSignerPrivateKey(env, signerId));
      return { signerId, entityId: generateLazyEntityId([new ethers.Wallet(key).address], 1n).toLowerCase() };
    });
    const finalized = ({ entityId, signerId }: typeof parties[number]): number =>
      Number(env.state.eReplicas.get(`${entityId}:${signerId}`)?.state.lastFinalizedJHeight ?? 0);
    const failures: string[] = [];
    const add = async (party: typeof parties[number]): Promise<void> => {
      const { entityId, signerId } = party;
      await commitRuntimeInput(env, { runtimeTxs: [createTestEntityImportRuntimeTx(env, { entityId, signerId, data: {
        isProposer: true,
        config: { mode: 'proposer-based', threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction },
      } })], entityInputs: [] });
      const tip = await provider.getBlockNumber();
      for (let attempt = 0; attempt < 40 && finalized(party) < tip; attempt += 1) {
        await Bun.sleep(100);
        await processJEvents(env);
      }
      expect(finalized(party)).toBeGreaterThanOrEqual(tip);
    };
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => { failures.push(`exit:${code}`); }) as typeof process.exit);
    try {
      adapter.startWatching(env);
      await add(parties[0]!);
      // What `importJ` commits for this network: the rows that the adapter reads at the tip.
      const live = () => env.state.jReplicas.get(NAME)!;
      live().tokenRegistry ??= await adapter.getTokenRegistry();
      const [token] = live().tokenRegistry!;
      console.log('REGISTRY', live().tokenRegistry!.map(({ tokenId, symbol, address }) => `${tokenId}:${symbol}:${address}`));
      // An established Entity: it holds money, so the next start is no fresh one.
      await adapter.debugFundReserves(parties[0]!.entityId, 1, 1_000n);
      for (let attempt = 0; attempt < 40 && finalized(parties[0]!) < await provider.getBlockNumber(); attempt += 1) {
        await Bun.sleep(100);
        await processJEvents(env);
      }
      if (renamedTo) await renameToken(provider, token!.address, renamedTo);
      const symbol = await new ethers.Contract(token!.address, ['function symbol() view returns (string)'], provider).getFunction('symbol')();
      console.log('SYMBOL_ON_CHAIN', symbol, 'COMMITTED', token!.symbol);
      expect(symbol).toBe(renamedTo ?? token!.symbol);

      await add(parties[1]!).catch((error: Error) => { failures.push(error.message); });
      console.log('AFTER', { failures: failures.map(text => text.slice(0, 500)), status: env.infrastructure!.operatorStatus, detail: env.infrastructure!.fatalDebugPayload?.message?.slice(0, 500) });
      expect({ failures, operatorStatus: env.infrastructure!.operatorStatus, finalized: finalized(parties[1]!) > 0 })
        .toEqual({ failures: [], operatorStatus: undefined, finalized: true });
      expect(live().tokenRegistry![0]!.symbol).toBe(token!.symbol);
    } finally {
      exitSpy.mockRestore();
    }
  }, 60_000);
