import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { ethers } from 'ethers';

import { encodeSingleSignerBoard, hashBoard } from '../../../../entity/factory';
import { createJAdapter, createXlnJsonRpcProvider } from '../../../../jurisdiction/adapter';
import type { JAdapter } from '../../../../jurisdiction/adapter/types';
import { verifyGetProofResponse, type GetProofResponse } from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-state-proof';
import {
  depositoryEntityNonceSlot,
  depositoryReserveSlot,
  depositorySecretRevealSlot,
  depositoryTokenCountSlot,
  entityRegistryActionNonceSlot,
  entityRegistryBoardEpochSlot,
  entityRegistryFieldSlot,
  entityRegistryNextNumberSlot,
} from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-storage-slots';
import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import { startLocalChain } from '../../../helpers/jurisdiction/local-chain';

const CHAIN_ID = 31_337;
const TOKEN_ID = 1n;
const MINTED = 123_456_789n;

let anvil: ChildProcess | null = null;
let adapter: JAdapter | null = null;
let provider: ethers.JsonRpcProvider;

beforeAll(async () => {
  const chain = await startLocalChain(CHAIN_ID);
  anvil = chain.process;
  provider = createXlnJsonRpcProvider(chain.rpcUrl);
  adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: chain.rpcUrl });
  await adapter.deployStack();
}, 60_000);

afterAll(async () => {
  await provider?.destroy();
  anvil?.kill('SIGKILL');
});

test('derived Depository/EntityRegistry slots prove the same values as the contract getters', async () => {
  const jAdapter = adapter!;
  const encodedBoard = encodeSingleSignerBoard(ethers.Wallet.createRandom().address);
  const boardHash = hashBoard(encodedBoard).toLowerCase();
  await (await jAdapter.entityRegistry.registerNumberedEntity(encodedBoard)).wait();
  const entityNumber = (await jAdapter.entityRegistry.nextNumber()) - 1n;
  const entityId = ethers.toBeHex(entityNumber, 32);
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const hashlock = hashHtlcSecret(secret);
  await (await jAdapter.depository.revealSecret(secret)).wait();
  const receipt = await (await jAdapter.depository.mintToReserve(entityId, TOKEN_ID, MINTED)).wait();
  const blockTag = ethers.toQuantity(Number(receipt!.blockNumber));
  const block = await provider.send('eth_getBlockByNumber', [blockTag, false]);
  const stateRoot = String(block.stateRoot);

  const prove = async (address: string, slots: bigint[]) => {
    const response = (await provider.send(
      'eth_getProof',
      [address, slots.map(slot => ethers.toBeHex(slot, 32)), blockTag],
    )) as GetProofResponse;
    return verifyGetProofResponse(stateRoot, address, slots, response).storage;
  };

  const entitySlots = {
    nextNumber: entityRegistryNextNumberSlot(),
    currentBoardHash: entityRegistryFieldSlot(entityId, 'currentBoardHash'),
    previousBoardHash: entityRegistryFieldSlot(entityId, 'previousBoardHash'),
    previousBoardValidUntil: entityRegistryFieldSlot(entityId, 'previousBoardValidUntil'),
    registrationBlock: entityRegistryFieldSlot(entityId, 'registrationBlock'),
    boardEpoch: entityRegistryBoardEpochSlot(entityId),
    actionNonce: entityRegistryActionNonceSlot(entityId),
  };
  const ep = await prove(jAdapter.addresses.entityRegistry, Object.values(entitySlots));
  const onChainEntity = await jAdapter.entityRegistry.entities(entityId, { blockTag });
  expect(ep.get(entitySlots.nextNumber)).toBe(await jAdapter.entityRegistry.nextNumber({ blockTag }));
  expect(ethers.toBeHex(ep.get(entitySlots.currentBoardHash)!, 32)).toBe(boardHash);
  expect(ethers.toBeHex(ep.get(entitySlots.currentBoardHash)!, 32)).toBe(String(onChainEntity.currentBoardHash).toLowerCase());
  expect(ep.get(entitySlots.previousBoardHash)).toBe(BigInt(onChainEntity.previousBoardHash));
  expect(ep.get(entitySlots.previousBoardValidUntil)).toBe(BigInt(onChainEntity.previousBoardValidUntil));
  expect(ep.get(entitySlots.registrationBlock)).toBe(BigInt(onChainEntity.registrationBlock));
  expect(ep.get(entitySlots.registrationBlock)).toBeGreaterThan(0n);
  expect(ep.get(entitySlots.boardEpoch)).toBe(await jAdapter.entityRegistry.boardEpochs(entityId, { blockTag }));
  expect(ep.get(entitySlots.actionNonce)).toBe(await jAdapter.entityRegistry.entityActionNonces(entityId, { blockTag }));

  const depositorySlots = {
    reserve: depositoryReserveSlot(entityId, TOKEN_ID),
    entityNonce: depositoryEntityNonceSlot(entityId),
    tokenCount: depositoryTokenCountSlot(),
    secretReveal: depositorySecretRevealSlot(hashlock),
  };
  const dep = await prove(jAdapter.addresses.depository, Object.values(depositorySlots));
  expect(dep.get(depositorySlots.reserve)).toBe(MINTED);
  expect(dep.get(depositorySlots.reserve)).toBe(await jAdapter.depository._reserves(entityId, TOKEN_ID, { blockTag }));
  expect(dep.get(depositorySlots.entityNonce)).toBe(await jAdapter.depository.entityNonces(entityId, { blockTag }));
  expect(dep.get(depositorySlots.tokenCount)).toBe(await jAdapter.depository.getTokensLength({ blockTag }));
  expect(dep.get(depositorySlots.tokenCount)).toBeGreaterThan(TOKEN_ID);
  expect(dep.get(depositorySlots.secretReveal)).toBe(await jAdapter.depository.secretReveals(hashlock, { blockTag }));
  expect(dep.get(depositorySlots.secretReveal)).toBeGreaterThan(0n);
}, 60_000);
