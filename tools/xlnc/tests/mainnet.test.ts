import { encodeSingleSignerFoundationBoardPayload } from '../../../core/hanko/onchain-domain';
import { planMainnetDeployment } from '../deployment-plan';
import { createHash } from 'node:crypto';
import { safeStringify } from '../../../core/protocol/serialization';
import { readInstallation } from '../sync/mainnet-observer';
import { expect, test } from 'bun:test';
import { encodeRlp, getCreateAddress, toBeHex, ZeroAddress, ZeroHash } from 'ethers';
import { verifyMainnetGenesis, XLNC_MAINNET_PROFILE } from '../mainnet';
import { generatorConfig } from '../network';

// The registry treats values below 2^64 as numbered Entities, not signing addresses.
const deployer = '0xabcde0123456789abcde0123456789abcde01234';
const validator = '0xbadcbe0123456789abcde0123456789abcde0123';
const create = (nonce: number) => getCreateAddress({ from: deployer, nonce }).toLowerCase();

function candidate() {
  const { genesis } = generatorConfig(deployer, {
    name: 'candidate',
    chainId: 2050,
    validators: 1,
    blockPeriodSeconds: 30,
    rpcPort: 19451,
  });
  const transition = { block: 4, validatorselectionmode: 'contract', validatorcontractaddress: create(3) };
  return {
    ...genesis,
    config: { ...genesis.config, transitions: { qbft: [transition] } },
    alloc: { [deployer.slice(2)]: { balance: '0x01' } },
    extraData: encodeRlp([ZeroHash, [validator], [], '0x', []]),
  };
}

test('XLNC mainnet separates the contract voting bounds from annual recommendations', () => {
  expect(XLNC_MAINNET_PROFILE).toEqual({
    chainId: 2050,
    blockPeriodSeconds: 30,
    gasLimit: 10_000_000,
    gasTarget: 5_000_000,
    voteIntervalBlocks: 525_600,
    voteNoticeBlocks: 5_760,
    maxRaisePercent: 5,
    recommendedFirstYearPercent: 0,
    recommendedAnnualPercent: 5,
    governanceBlock: 4,
    creationOrder: ['HankoVerifier', 'EntityRegistryOps', 'EntityRegistry', 'XLNCGovernance'],
  });
  verifyMainnetGenesis(candidate());
});

test('profile binds the governance transition and the exact execution rules', () => {
  const genesis = candidate();
  const { config } = genesis;
  const [transition] = config.transitions.qbft;
  if (!transition) throw new Error('Missing candidate transition');
  for (const override of [
    { chainId: 391337 },
    { qbft: { ...config.qbft, blockperiodseconds: 1 } },
    { qbft: { ...config.qbft, requesttimeoutseconds: 59 } },
    { londonBlock: 1 },
    { blobSchedule: { cancun: { ...config.blobSchedule.cancun, max: 1 } } },
    { fixedBaseFee: '0x1' },
    { zeroBaseFee: true },
    { checkpoint: {} },
    { transitions: {} },
    { transitions: { qbft: [transition, transition] } },
    { transitions: { qbft: [{ ...transition, block: 15 }] } },
    { transitions: { qbft: [{ ...transition, validatorselectionmode: 'blockheader' }] } },
    { transitions: { qbft: [{ ...transition, validatorcontractaddress: create(2) }] } },
  ]) {
    expect(() => verifyMainnetGenesis({ ...genesis, config: { ...config, ...override } })).toThrow('PROFILE_MISMATCH');
  }
  for (const gasLimit of [9_999_998, 10_000_001, 10_500_000]) {
    expect(() => verifyMainnetGenesis({ ...genesis, gasLimit: toBeHex(gasLimit) })).toThrow('PROFILE_MISMATCH');
  }
  expect(() => verifyMainnetGenesis({ ...genesis, baseFeePerGas: '0x0' })).toThrow('PROFILE_MISMATCH');
});

test('only one funded deployer and one distinct bootstrap validator are admitted for review', () => {
  const genesis = candidate();
  const account = deployer.slice(2);
  for (const balance of ['0x0', '0x00', '0x' + '1'.repeat(65), '-1', 1]) {
    expect(() => verifyMainnetGenesis({ ...genesis, alloc: { [account]: { balance } } })).toThrow('MAINNET_BALANCE');
  }
  for (const alloc of [
    {},
    { ...genesis.alloc, [validator.slice(2)]: { balance: '0x1' } },
    { [account]: { balance: '0x1', code: '0x00' } },
    { [ZeroAddress.slice(2)]: { balance: '0x1' } },
  ]) expect(() => verifyMainnetGenesis({ ...genesis, alloc })).toThrow();
  for (const validators of [[], [ZeroAddress], [deployer], [create(3)], [validator, validator]]) {
    const extraData = encodeRlp([ZeroHash, validators, [], '0x', []]);
    expect(() => verifyMainnetGenesis({ ...genesis, extraData })).toThrow();
  }
});

test('a full node starts only with a matching mainnet installation and pinned genesis', () => {
  const genesis = safeStringify(candidate());
  const local = {
    chainId: 2050, genesisFileSha256: createHash('sha256').update(genesis).digest('hex'),
    genesisHash: toBeHex(500, 32), depository: create(8), entityRegistry: create(2),
    entityRegistryDeploymentBlock: 3, peers: ['enode://' + 'a'.repeat(128) + '@127.0.0.1:29451'],
  };
  const parse = (change: Partial<typeof local>) => readInstallation(safeStringify({ ...local, ...change }), genesis);
  expect(parse({}).chainId).toBe(2050);
  expect(() => parse({ genesisFileSha256: '0'.repeat(64) })).toThrow('GENESIS');
  expect(() => parse({ genesisHash: ZeroHash })).toThrow('GENESIS');
  expect(() => parse({ chainId: 391337 })).toThrow('GENESIS');
  expect(() => parse({ depository: create(2) })).toThrow('DEPLOYMENT');
  expect(() => parse({ entityRegistryDeploymentBlock: 4 })).toThrow('DEPLOYMENT');
  expect(() => parse({ peers: [] })).toThrow('PEERS');
  expect(() => readInstallation(safeStringify(local), genesis + '\n')).toThrow('GENESIS');
});

test('the offline deployment plan binds all nine creations and the one-time registry call to the new genesis', async () => {
  const text = safeStringify(candidate());
  const board = encodeSingleSignerFoundationBoardPayload(deployer);
  const operator = '0xcdef0123456789abcde0123456789abcde012345';
  const result = await planMainnetDeployment(text, operator, board);
  expect(result.launchAuthorized).toBe(false);
  expect(result.chainId).toBe(2050);
  expect(result.creations.map(item => item.address.toLowerCase())).toEqual(Array.from({ length: 9 }, (_, n) => create(n)));
  expect(result.creations.filter(item => item.phase === 'before-transition').map(item => item.unit))
    .toEqual([...XLNC_MAINNET_PROFILE.creationOrder]);
  expect(result.creations[3]?.data.toLowerCase()).toContain(create(2).slice(2));
  expect(result.creations[8]?.data.toLowerCase()).toContain(create(5).slice(2));
  expect(result.binding.nonce).toBe(9);
  expect(result.binding.to.toLowerCase()).toBe(create(2));
  expect(result.binding.data.toLowerCase()).toEndWith(create(8).slice(2));
  for (const address of [deployer, validator, create(3), ZeroAddress])
    await expect(planMainnetDeployment(text, address, board)).rejects.toThrow('ROLES');
  await expect(planMainnetDeployment(text, operator, '0x01')).rejects.toThrow('BOARD_ENCODING');
});
