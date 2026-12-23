import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcProvider, Wallet, ethers } from 'ethers';

import { Depository__factory } from '../../../../jurisdictions/typechain-types/index.ts';
import { TronSigner } from '../../../jurisdiction/adapter/operations/tron-signer';
import {
  assertWatchtowerSubmissionSupported,
  createWatchtowerSigner,
  parseWatchtowerTronChainIds,
} from '../../../node/watchtower/submission-support';
import { encodeTowerCounterDisputeRemedy, runWatchtowerSweep } from '../../../node/watchtower/action';
import { createWatchtowerStore } from '../../../node/watchtower/store';
import {
  buildTowerAppointmentOwnerMessage,
  encryptTowerPayloadForWatchSeed,
} from '../../../node/storage/recovery/bundle/crypto';
import { PROOF_BODY_ABI } from '../../../protocol/dispute/proof-body';
import { encodeInt512 } from '../../../protocol/crypto/abi-money';
import type {
  EncryptedRuntimeRecoveryBundleV1,
  TowerAppointmentV1,
  TowerCounterDisputeRemedy,
  TowerLastResortPayloadV1,
} from '../../../node/storage/recovery/bundle/types';

const TRON_NILE_CHAIN_ID = 3448148188;
const TRON_MAINNET_CHAIN_ID = 728126428;
// Native java-tron private chain used by scripts/tron/native-stand.ts (genesis block hash 0x8fe409fb).
const SELF_HOSTED_TVM_CHAIN_ID = 2414086651;
const DEPOSITORY_INTERFACE = Depository__factory.createInterface();
const ABI_CODER = ethers.AbiCoder.defaultAbiCoder();
const PROOF_BODY_PARAM = ethers.ParamType.from(PROOF_BODY_ABI);
const WATCH_SEED = `0x${'ab'.repeat(32)}`;
const WATCHED_ENTITY = `0x${'11'.repeat(32)}`;
const COUNTER_ENTITY = `0x${'22'.repeat(32)}`;
const DEPOSITORY_ADDRESS = '0x75eb26153b18feef80006573bd2b38ea7235d25e';
const TRON_RPC = 'https://nile.trongrid.io/jsonrpc';
const TOWER_KEY = `0x${'55'.repeat(32)}`;
const OWNER_KEY = `0x${'66'.repeat(32)}`;

const encodeDisputeHash = (params: {
  initialNonce: number;
  startedByLeft: boolean;
  initialProposerIsLeft: boolean;
  disputeTimeout: bigint;
  leftResponseSeconds: bigint;
  rightResponseSeconds: bigint;
  initialProofbodyHash: string;
  disputeStartTimestamp: bigint;
  starterInitialArgumentsCommitment: string;
  starterCounterArgumentsCommitment: string;
  starterCounterProofCommitment: string;
}): string => ethers.keccak256(
  ethers.solidityPacked(
    ['uint256', 'bool', 'bool', 'uint256', 'uint32', 'uint32', 'bytes32', 'uint256', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'bool'],
    [
      BigInt(params.initialNonce),
      params.startedByLeft,
      params.initialProposerIsLeft,
      params.disputeTimeout,
      params.leftResponseSeconds,
      params.rightResponseSeconds,
      params.initialProofbodyHash,
      params.disputeStartTimestamp,
      params.starterInitialArgumentsCommitment,
      params.starterCounterArgumentsCommitment,
      params.starterCounterProofCommitment,
      0n,
      ethers.ZeroHash,
      false,
    ],
  ),
);

const argCommitment = (value: string, startedByLeft: boolean, startTs: bigint): string =>
  ethers.keccak256(ABI_CODER.encode(['bytes', 'bool', 'uint256'], [value, startedByLeft, startTs]));

const makeTronAppointment = async (
  towerAddress: string,
  proofNonce: number,
): Promise<{
  appointment: TowerAppointmentV1;
  proofBodyHash: string;
}> => {
  const ownerWallet = new Wallet(OWNER_KEY);
  const runtimeId = ownerWallet.address.toLowerCase();
  const lookupKey = `0x${'77'.repeat(32)}`;
  const finalProofbody = {
    watchSeed: WATCH_SEED,
    leftResponseSeconds: 100n,
    rightResponseSeconds: 100n,
    offdeltas: [500n],
    tokenIds: [1n],
    transformers: [],
  };
  const proofBodyHash = ethers.keccak256(
    ABI_CODER.encode([PROOF_BODY_PARAM], [{ ...finalProofbody, offdeltas: finalProofbody.offdeltas.map(encodeInt512) }]),
  ).toLowerCase();
  const remedy: TowerCounterDisputeRemedy = {
    version: 1,
    type: 'counter_dispute_remedy',
    rpcUrl: TRON_RPC,
    chainId: TRON_NILE_CHAIN_ID,
    depositoryAddress: DEPOSITORY_ADDRESS,
    watchedEntityId: WATCHED_ENTITY,
    towerAddress,
    lastResortWindowSeconds: 40,
    appointmentSequence: proofNonce,
    ownerAuthorizationHanko: '0x1234',
    paymentSecrets: [],
    latestProof: {
      counterentity: COUNTER_ENTITY,
      finalNonce: proofNonce,
      proposerIsLeft: true,
      finalProofbody,
      leftArguments: '0x',
      rightArguments: '0x',
      sig: '0x5678',
    },
  };
  const lastResortPayload: TowerLastResortPayloadV1 = {
    triggerHint: `chain:${TRON_NILE_CHAIN_ID}:acct:${WATCHED_ENTITY}:${COUNTER_ENTITY}`,
    watch: {
      rpcUrl: TRON_RPC,
      chainId: TRON_NILE_CHAIN_ID,
      depositoryAddress: DEPOSITORY_ADDRESS,
      watchedEntityId: WATCHED_ENTITY,
      counterentity: COUNTER_ENTITY,
    },
    encryptedRemedy: await encryptTowerPayloadForWatchSeed(encodeTowerCounterDisputeRemedy(remedy), WATCH_SEED),
    actionKind: 'counter_dispute_only',
    appointmentSequence: proofNonce,
    proofNonce,
    proofBodyHash,
    responseMode: 'last_resort',
    lastResortWindowSeconds: 40,
  };
  const bundle: EncryptedRuntimeRecoveryBundleV1 = {
    version: 1,
    runtimeId,
    lookupKey,
    height: 1,
    createdAt: 1_000,
    bundleHash: `0x${'88'.repeat(32)}`,
    iv: '0x1234',
    ciphertext: '0xabcd',
  };
  const signedAt = 1_000;
  const signature = await ownerWallet.signMessage(
    buildTowerAppointmentOwnerMessage(runtimeId, 'delayed_last_resort', lookupKey, 0, bundle, signedAt, lastResortPayload),
  );
  return {
    proofBodyHash,
    appointment: {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle,
      lastResortPayload,
      ownerProof: { runtimeId, signedAt, signature },
    },
  };
};

describe('native TRON watchtower submission', () => {
  test('selects TronSigner for TRON networks and Wallet for EVM networks while rejecting invalid chain ids', async () => {
    expect(() => assertWatchtowerSubmissionSupported(0)).toThrow('WATCHTOWER_CHAIN_ID_INVALID:0');
    expect(() => assertWatchtowerSubmissionSupported(-1)).toThrow('WATCHTOWER_CHAIN_ID_INVALID:-1');

    const towerWallet = new Wallet(TOWER_KEY);
    const provider = new JsonRpcProvider('http://127.0.0.1:18545/jsonrpc', TRON_NILE_CHAIN_ID, { staticNetwork: true });
    try {
      const nileSigner = await createWatchtowerSigner({
        chainId: TRON_NILE_CHAIN_ID,
        rpcUrl: TRON_RPC,
        provider,
        towerWallet,
      });
      expect(nileSigner).toBeInstanceOf(TronSigner);
      expect((await nileSigner.getAddress()).toLowerCase()).toBe(towerWallet.address.toLowerCase());

      const mainnetSigner = await createWatchtowerSigner({
        chainId: TRON_MAINNET_CHAIN_ID,
        rpcUrl: 'https://api.trongrid.io/jsonrpc',
        provider,
        towerWallet,
      });
      expect(mainnetSigner).toBeInstanceOf(TronSigner);
      expect((await mainnetSigner.getAddress()).toLowerCase()).toBe(towerWallet.address.toLowerCase());

      const evmSigner = await createWatchtowerSigner({
        chainId: 11155111,
        rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
        provider,
        towerWallet,
      });
      expect(evmSigner).toBeInstanceOf(Wallet);
      expect((await evmSigner.getAddress()).toLowerCase()).toBe(towerWallet.address.toLowerCase());
    } finally {
      provider.destroy();
    }
  });

  test('a self-hosted TVM chain signs with TronSigner only when the operator declares it', async () => {
    const towerWallet = new Wallet(TOWER_KEY);
    const provider = new JsonRpcProvider('http://127.0.0.1:18545/jsonrpc', SELF_HOSTED_TVM_CHAIN_ID, { staticNetwork: true });
    const params = { chainId: SELF_HOSTED_TVM_CHAIN_ID, rpcUrl: 'http://127.0.0.1:18545/jsonrpc', provider, towerWallet };
    try {
      const declared = await createWatchtowerSigner({ ...params, tronChainIds: [SELF_HOSTED_TVM_CHAIN_ID] });
      expect(declared).toBeInstanceOf(TronSigner);
      expect((await declared.getAddress()).toLowerCase()).toBe(towerWallet.address.toLowerCase());
      // Adversarial: an appointment naming this chain id cannot opt a tower into TVM signing.
      expect(await createWatchtowerSigner({ ...params, tronChainIds: [] })).toBeInstanceOf(Wallet);
      expect(await createWatchtowerSigner({ ...params, tronChainIds: [TRON_NILE_CHAIN_ID] })).toBeInstanceOf(Wallet);
    } finally {
      provider.destroy();
    }
  });

  test('operator TVM chain list is parsed strictly', () => {
    expect(parseWatchtowerTronChainIds(undefined)).toEqual([]);
    expect(parseWatchtowerTronChainIds(' 2414086651 , 31338 ')).toEqual([2414086651, 31338]);
    for (const bad of ['abc', '0', '-5', '1.5', '1e3', '99999999999999999999']) {
      expect(() => parseWatchtowerTronChainIds(bad)).toThrow('WATCHTOWER_TRON_CHAIN_ID_INVALID');
    }
  });

  test('sweeps a TRON Nile dispute using raw eth_getBlockByNumber (stateRoot="0x") and submits counter-dispute', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xln-tron-watchtower-'));
    const store = createWatchtowerStore({ dbPath: dir, towerPrivateKey: TOWER_KEY });
    try {
      const towerWallet = new Wallet(TOWER_KEY);
      const { appointment } = await makeTronAppointment(towerWallet.address.toLowerCase(), 12);
      await store.upsertAppointment(appointment);

      const startTs = 1_700_000_000n;
      const disputeTimeout = startTs + 200n;
      const currentTs = disputeTimeout - 20n; // inside 40s last-resort window
      const initialProofbodyHash = `0x${'99'.repeat(32)}`;
      const initialArgCommit = argCommitment('0x', false, startTs);
      const disputeHash = encodeDisputeHash({
        initialNonce: 10,
        startedByLeft: false,
        initialProposerIsLeft: false,
        disputeTimeout,
        leftResponseSeconds: 100n,
        rightResponseSeconds: 100n,
        initialProofbodyHash,
        disputeStartTimestamp: startTs,
        starterInitialArgumentsCommitment: initialArgCommit,
        starterCounterArgumentsCommitment: initialArgCommit,
        starterCounterProofCommitment: ethers.ZeroHash,
      });

      const eventFragment = DEPOSITORY_INTERFACE.getEvent('DisputeStarted')!;
      const encodedLog = DEPOSITORY_INTERFACE.encodeEventLog(eventFragment, [
        COUNTER_ENTITY,
        WATCHED_ENTITY,
        10n,
        false,
        initialProofbodyHash,
        WATCH_SEED,
        '0x',
        '0x',
        ethers.ZeroHash,
        disputeTimeout,
        startTs,
        100n,
        100n,
        '0x',
      ]);

      const submittedCalls: Array<{ entityId: string; finalNonce: number; sequence: number }> = [];
      let rawBlockCalls = 0;

      const result = await runWatchtowerSweep(store, {
        towerPrivateKey: TOWER_KEY,
        allowedRpcUrls: [TRON_RPC],
        now: () => 2_000,
        providerFactory: () => ({
          getBlockNumber: async () => 50,
          // Deliberately omit getBlock: native java-tron emits stateRoot="0x",
          // which ethers rejects if formatted as a full block; raw send must suffice.
          send: async (method: string, params: unknown[]) => {
            if (method === 'eth_blockNumber') return '0x32';
            if (method === 'eth_call') return ethers.ZeroHash;
            if (method === 'eth_getBlockByNumber') {
              rawBlockCalls += 1;
              const blockNum = Number(BigInt(String(params[0])));
              const ts = blockNum < 40 ? startTs - 30n : blockNum === 50 ? currentTs : startTs;
              return { number: `0x${blockNum.toString(16)}`, timestamp: `0x${ts.toString(16)}`, stateRoot: '0x' };
            }
            throw new Error(`UNEXPECTED_RPC:${method}`);
          },
          getLogs: async () => [{ topics: encodedLog.topics, data: encodedLog.data }],
        }),
        contractFactory: async () => ({
          entityRegistry: async () => DEPOSITORY_ADDRESS,
          _accounts: async () => ({
            nonce: 10n,
            disputeHash,
            disputeTimeout,
            disputeStartTimestamp: startTs,
            leftResponseSeconds: 100n,
            rightResponseSeconds: 100n,
            disputeInitialProofbodyHash: initialProofbodyHash,
            disputeInitialProposerIsLeft: false,
            disputeCounterNonce: 0n,
            disputeCounterProofbodyHash: ethers.ZeroHash,
            disputeCounterProposerIsLeft: false,
            starterInitialArgumentsCommitment: initialArgCommit,
            starterCounterArgumentsCommitment: initialArgCommit,
            starterCounterProofCommitment: ethers.ZeroHash,
            disputeStartedByLeft: false,
          }),
          watchtowerCounterDispute: async (entityId, finalization, _window, sequence) => {
            submittedCalls.push({ entityId, finalNonce: finalization.finalNonce, sequence });
            return { hash: `0x${'cc'.repeat(32)}`, wait: async () => ({ blockNumber: 51 }) };
          },
        }),
      });

      expect(result).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
      expect(rawBlockCalls).toBeGreaterThan(1);
      expect(submittedCalls).toEqual([{ entityId: WATCHED_ENTITY, finalNonce: 12, sequence: 12 }]);
      const receipts = await store.listActionReceipts(appointment.lookupKey);
      expect(receipts[0]?.status).toBe('submitted');
      expect(receipts[0]?.blockNumber).toBe(51);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
