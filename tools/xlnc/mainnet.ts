#!/usr/bin/env bun
/** Offline candidate review only. Never starts a client, loads keys or sends transactions. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { decodeRlp, encodeRlp, getAddress, getCreateAddress, isHexString, toBeHex, ZeroAddress, ZeroHash } from 'ethers';
import { XLNC_GAS_LIMIT, XLNC_MAINNET_CHAIN_ID } from '../../core/jurisdiction/adapter/chain-ids';
import { safeParse, safeStringify } from '../../core/protocol/serialization';
import { record } from '../../core/support/boundary-guards';

export const XLNC_MAINNET_PROFILE = Object.freeze({
  chainId: XLNC_MAINNET_CHAIN_ID,
  blockPeriodSeconds: 30,
  gasLimit: XLNC_GAS_LIMIT,
  gasTarget: XLNC_GAS_LIMIT / 2,
  voteIntervalBlocks: 525_600,
  voteNoticeBlocks: 5_760,
  maxRaisePercent: 5,
  // Voting guidance only. The contract allows a separate raise at each of two annual boundaries.
  recommendedFirstYearPercent: 0,
  recommendedAnnualPercent: 5,
  // Proposed bootstrap from governance/solo.ts, subject to separate owner approval.
  governanceBlock: 4,
  creationOrder: Object.freeze(['HankoVerifier', 'EntityRegistryOps', 'EntityRegistry', 'XLNCGovernance']),
});

function allocation(raw: unknown) {
  const accounts = record(raw, 'XLNC_MAINNET_ALLOC');
  const [account] = Object.keys(accounts);
  if (!account || !/^[0-9a-fA-F]{40}$/.test(account)) throw new Error('XLNC_MAINNET_DEPLOYER');
  const deployer = getAddress('0x' + account);
  if (deployer === ZeroAddress) throw new Error('XLNC_MAINNET_DEPLOYER');
  // Supply is a separate decision. Only a positive uint256 balance is admissible for review.
  const balance = record(accounts[account], 'XLNC_MAINNET_ALLOC')['balance'];
  if (typeof balance !== 'string' || !/^0x[0-9a-f]{1,64}$/.test(balance) || BigInt(balance) === 0n)
    throw new Error('XLNC_MAINNET_BALANCE');
  return { deployer, alloc: { [account]: { balance } } };
}

function initialValidator(raw: unknown, deployer: string): string {
  // RLP of one 20-byte validator, zero vanity, empty vote, round zero and no seals.
  if (!isHexString(raw, 60)) throw new Error('XLNC_MAINNET_QBFT');
  const rlp = decodeRlp(raw);
  const validator = Array.isArray(rlp) && Array.isArray(rlp[1]) ? rlp[1][0] : undefined;
  if (!isHexString(validator, 20) || validator === ZeroAddress || validator === deployer.toLowerCase())
    throw new Error('XLNC_MAINNET_VALIDATOR');
  return validator;
}

/**
 * Compare the entire pre-checkpoint genesis, including settings absent from the genesis block hash.
 * Identity still requires an independently pinned file digest, block-zero hash and release artifacts.
 */
export function verifyMainnetGenesis(genesis: unknown) {
  const input = record(genesis, 'XLNC_MAINNET_GENESIS');
  const { deployer, alloc } = allocation(input['alloc']);
  const validator = initialValidator(input['extraData'], deployer);
  const profile = XLNC_MAINNET_PROFILE;
  const addresses = profile.creationOrder.map((_, nonce) => getCreateAddress({ from: deployer, nonce }).toLowerCase());
  const governance = addresses[profile.creationOrder.indexOf('XLNCGovernance')];
  if (!governance || addresses.includes(validator)) throw new Error('XLNC_MAINNET_BOOTSTRAP_ADDRESSES');
  const expected = {
    config: {
      chainId: profile.chainId,
      londonBlock: 0,
      shanghaiTime: 0,
      cancunTime: 0,
      blobSchedule: { cancun: { target: 0, max: 0, baseFeeUpdateFraction: 3338477 } },
      qbft: { blockperiodseconds: profile.blockPeriodSeconds, epochlength: 30000, requesttimeoutseconds: 60 },
      transitions: {
        qbft: [{ block: profile.governanceBlock, validatorselectionmode: 'contract', validatorcontractaddress: governance }],
      },
    },
    nonce: '0x0',
    timestamp: '0x0',
    gasLimit: toBeHex(profile.gasLimit),
    difficulty: '0x1',
    baseFeePerGas: toBeHex(1_000_000_000),
    mixHash: '0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365',
    coinbase: ZeroAddress,
    alloc,
    extraData: encodeRlp([ZeroHash, [validator], [], '0x', []]),
  };
  if (!isDeepStrictEqual(genesis, expected)) throw new Error('XLNC_MAINNET_GENESIS_PROFILE_MISMATCH');
  return { deployer, validator: getAddress(validator), governance: getAddress(governance) };
}

if (import.meta.main) {
  const path = Bun.argv[2];
  if (!path || Bun.argv.length !== 3) throw new Error('Usage: bun --no-env-file tools/xlnc/mainnet.ts <genesis.json>');
  const bytes = await readFile(path);
  verifyMainnetGenesis(safeParse(bytes.toString('utf8')));
  console.log(
    safeStringify(
      {
        profile: XLNC_MAINNET_PROFILE,
        genesisFileSha256: createHash('sha256').update(bytes).digest('hex'),
        launchAuthorized: false,
      },
      2,
    ),
  );
}
