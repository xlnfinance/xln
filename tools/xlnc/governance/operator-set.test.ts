import { test, expect } from 'bun:test';
import { createCustomCommon, Hardfork, Mainnet } from '@ethereumjs/common';
import { createAddressFromString, type Address } from '@ethereumjs/util';
import { createVM } from '@ethereumjs/vm';
import { getBytes, hexlify, id, toBeHex, Wallet } from 'ethers';
import { buildSingleSignerHanko } from '../../../core/hanko/batch';
import { encodeSingleSignerFoundationBoardPayload } from '../../../core/hanko/onchain-domain';
import { EntityRegistry__factory, EntityRegistryOps__factory, HankoVerifier__factory } from '../../../jurisdictions/typechain-types';
import { CHAIN_ID, GAS_LIMIT } from '../network';
import { boardBindings } from './operator-set';

// Use the real linked registry and HankoVerifier locally, without node keys or network calls.
async function registryFor(owners: string[]) {
  const common = createCustomCommon({ chainId: CHAIN_ID }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  const founder = owners[0];
  if (!founder) throw new Error('FOUNDER_REQUIRED');
  const caller = createAddressFromString(founder);
  async function call(data: string, to?: Address, isStatic = false) {
    const r = await vm.evm.runCall({
      caller,
      data: getBytes(data),
      gasLimit: BigInt(GAS_LIMIT),
      isStatic,
      ...(to ? { to } : {}),
    });
    if (r.execResult.exceptionError) throw r.execResult.exceptionError;
    return r;
  }
  const verifier = (await call(HankoVerifier__factory.bytecode)).createdAddress;
  if (!verifier) throw new Error('VERIFIER_MISSING');
  const ops = (await call(EntityRegistryOps__factory.bytecode)).createdAddress;
  if (!ops) throw new Error('REGISTRY_OPS_MISSING');
  const factory = new EntityRegistry__factory({
    'project/solidity/EntityRegistryOps.sol:EntityRegistryOps': ops.toString(),
    'project/solidity/HankoVerifier.sol:HankoVerifier': verifier.toString(),
  });
  const init = await factory.getDeployTransaction(founder, encodeSingleSignerFoundationBoardPayload(founder));
  const address = (await call(init.data)).createdAddress;
  if (!address) throw new Error('REGISTRY_MISSING');
  for (const owner of owners.slice(1)) {
    const board = encodeSingleSignerFoundationBoardPayload(owner);
    await call(factory.interface.encodeFunctionData('registerNumberedEntity', [board]), address);
  }
  return EntityRegistry__factory.connect(address.toString(), {
    provider: null,
    async call(request) {
      if (!request.data || request.blockTag !== 12) throw new Error('UNPINNED_READ');
      return hexlify((await call(request.data, address, true)).execResult.returnValue);
    },
  });
}

test('current board Hankos bind exactly this XLNC epoch and validator map', async () => {
  const wallets = Array.from({ length: 4 }, () => Wallet.createRandom());
  const registry = await registryFor(wallets.map(w => w.address));
  const operators = wallets.map((_, i) => ({ entityId: toBeHex(i + 1, 32), serverKey: toBeHex(i + 10, 20) }));
  const snapshot = {
    genesisHash: id('test genesis'),
    height: 12,
    epoch: 0,
    validators: operators.map(o => o.serverKey),
  };
  const prepared = await boardBindings(registry, snapshot, operators, 'prepare');
  expect(prepared.signaturesVerified).toBe(false);
  const signed = prepared.bindings.map(({ entityId, serverKey, digest }, i) => {
    const wallet = wallets[i];
    if (!wallet) throw new Error('OPERATOR_REQUIRED');
    return { entityId, serverKey, hanko: buildSingleSignerHanko(entityId, digest, wallet.privateKey) };
  });
  const verified = await boardBindings(registry, snapshot, [...signed].reverse(), 'verify');
  expect(verified.signaturesVerified).toBe(true);
  expect(verified.setHash).toBe(prepared.setHash);
  const verify = (rows: unknown) => boardBindings(registry, snapshot, rows, 'verify');
  await expect(verify(signed.slice(1))).rejects.toThrow('OPERATOR_COUNT');
  await expect(verify(operators)).rejects.toThrow('OPERATOR_HANKO');
  // A valid signature by a different registered entity must fail even when the digest matches.
  const [first, second] = prepared.bindings;
  const other = wallets[1];
  if (!first || !second || !other) throw new Error('OPERATORS_REQUIRED');
  const wrong = buildSingleSignerHanko(second.entityId, first.digest, other.privateKey);
  await expect(verify([{ ...signed[0], hanko: wrong }, ...signed.slice(1)])).rejects.toThrow('OPERATOR_UNAUTHORIZED');
  await expect(verify(signed.map((s, i) => ({ ...s, serverKey: operators[3 - i]?.serverKey })))).rejects.toThrow();
  for (const [change, reason] of [
    [{ entityId: toBeHex(2, 32) }, 'DUPLICATE_OPERATOR'],
    [{ serverKey: toBeHex(11, 20) }, 'DUPLICATE_VALIDATOR'],
    [{ serverKey: toBeHex(99, 20) }, 'OPERATOR_SET_MISMATCH'],
    [{ entityId: toBeHex(99, 32) }, 'UNREGISTERED_OPERATOR'],
  ] as const) {
    await expect(verify([{ ...signed[0], ...change }, ...signed.slice(1)])).rejects.toThrow(reason);
  }
  await expect(boardBindings(registry, { ...snapshot, epoch: 1 }, signed, 'verify')).rejects.toThrow();
  await expect(
    boardBindings(registry, { ...snapshot, genesisHash: id('different') }, signed, 'verify'),
  ).rejects.toThrow();
});
