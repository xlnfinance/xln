#!/usr/bin/env bun
/** Review only. No provider, signing keys, gas assumptions or transaction submission. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { getAddress, getCreateAddress, isHexString, keccak256, ZeroAddress } from 'ethers';
import { safeParse, safeStringify } from '../../core/protocol/serialization';
import {
  ClauseEvaluator__factory,
  Court__factory,
  Depository__factory,
  DepositoryOps__factory,
  EntityRegistry__factory,
  EntityRegistryOps__factory,
  HankoVerifier__factory,
  HashLadderRegistry__factory,
  XLNCGovernance__factory,
} from '../../jurisdictions/typechain-types';
import { verifyMainnetGenesis, XLNC_MAINNET_PROFILE } from './mainnet';

export async function planMainnetDeployment(genesis: string, operatorAddress: string, boardPayload: string) {
  const { deployer, validator, governance } = verifyMainnetGenesis(safeParse(genesis));
  const operator = getAddress(operatorAddress);
  const create = (nonce: number) => getCreateAddress({ from: deployer, nonce });
  const units = [...XLNC_MAINNET_PROFILE.creationOrder, 'Court', 'ClauseEvaluator', 'DepositoryOps',
    'HashLadderRegistry', 'Depository'];
  const addresses = units.map((_, nonce) => create(nonce));
  if (create(3) !== governance || new Set([ZeroAddress, deployer, validator, operator, ...addresses]).size !== units.length + 4)
    throw new Error('XLNC_MAINNET_ROLES');
  if (!isHexString(boardPayload, true) || boardPayload.length < 66 || (boardPayload.length - 2) % 64 !== 0)
    throw new Error('XLNC_MAINNET_BOARD_ENCODING');

  const registry = new EntityRegistry__factory({
    'project/solidity/HankoVerifier.sol:HankoVerifier': create(0),
    'project/solidity/EntityRegistryOps.sol:EntityRegistryOps': create(1),
  });
  const depository = new Depository__factory({
    'project/solidity/Court.sol:Court': create(4),
    'project/solidity/DepositoryOps.sol:DepositoryOps': create(6),
    'project/solidity/HashLadderRegistry.sol:HashLadderRegistry': create(7),
  });
  const init = [
    HankoVerifier__factory.bytecode,
    EntityRegistryOps__factory.bytecode,
    (await registry.getDeployTransaction(deployer, boardPayload)).data,
    (await new XLNCGovernance__factory().getDeployTransaction(create(2), operator, validator)).data,
    Court__factory.bytecode,
    ClauseEvaluator__factory.bytecode,
    DepositoryOps__factory.bytecode,
    HashLadderRegistry__factory.bytecode,
    (await depository.getDeployTransaction(create(2), create(5))).data,
  ];
  if (init.length !== units.length) throw new Error('XLNC_MAINNET_PLAN_LENGTH');
  const creations = init.map((data, nonce) => ({
    nonce, unit: units[nonce], address: create(nonce), initCodeHash: keccak256(data), data,
    phase: nonce < XLNC_MAINNET_PROFILE.creationOrder.length ? 'before-transition' : 'after-verified-transition',
  }));
  return {
    launchAuthorized: false, chainId: XLNC_MAINNET_PROFILE.chainId,
    genesisFileSha256: createHash('sha256').update(genesis).digest('hex'),
    governanceBlock: XLNC_MAINNET_PROFILE.governanceBlock,
    deployer, validator, operator, boardPayloadHash: keccak256(boardPayload), creations,
    binding: {
      nonce: init.length, to: create(2),
      data: registry.interface.encodeFunctionData('bindShareDepository', [create(8)]),
    },
  };
}

if (import.meta.main) {
  const [, , file, operator, board] = Bun.argv;
  if (Bun.argv.length !== 5 || !file || !operator || !board)
    throw new Error('Usage: bun run xlnc:plan <genesis.json> <operator-address> <board-payload.hex>');
  const result = await planMainnetDeployment(await readFile(file, 'utf8'), operator, (await readFile(board, 'utf8')).trim());
  console.log(safeStringify(result, 2));
}
