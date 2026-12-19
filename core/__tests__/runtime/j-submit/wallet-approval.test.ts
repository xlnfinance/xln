import { describe, expect, test } from 'bun:test';
import { hexlify, keccak256, Wallet } from 'ethers';
import { committedAttemptHashes } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/receipt-event';
import { deriveSignerKeySync } from '../../../account/crypto';
import { createLazyEntity, generateLazyEntityId } from '../../../entity/factory';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { createEmptyEnv } from '../../../runtime';
import { validateRuntimeTx } from '../../../runtime/decode/runtime-tx';
import {
  createEvmWalletApprovalTx,
  readEvmWalletApproval,
  walletApprovalAbi,
} from '../../../runtime/j-submit/evm/wallet-approval';
import { applyRuntimeTx } from '../../../runtime/tx/tx-handlers';
import { decodeBuffer, encodeBuffer } from '../../../storage/codec/codec';
import { evmAttemptSlot } from '../../../storage/queries/evm-attempts';
import { validateDurableRuntimeState } from '../../../storage/wal/runtime-machine-schema/runtime-state';
import { createTestJReplica } from '../../helpers/j-replica';

const technicalSeed = 'runtime-wallet-approval-test';
const wallet = new Wallet(`0x${'01'.repeat(32)}`);
const payer = wallet.address.toLowerCase();
const entityId = generateLazyEntityId([payer], 1n).toLowerCase();
const token = `0x${'33'.repeat(20)}`;
const amount = 1_000_000n;
const jurisdiction = {
  address: 'browservm://test',
  name: 'Local',
  chainId: 31_337,
  depositoryAddress: `0x${'11'.repeat(20)}`,
  entityProviderAddress: `0x${'22'.repeat(20)}`,
};
const authority = { entityId, runId: 'original-approval-run', expiresAt: 60_000 };

function setupRuntime() {
  const env = createEmptyEnv(technicalSeed, 1);
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(
    jurisdiction.name,
    createTestJReplica({
      name: jurisdiction.name,
      chainId: jurisdiction.chainId,
      contracts: {
        depository: jurisdiction.depositoryAddress,
        entityProvider: jurisdiction.entityProviderAddress,
      },
    }),
  );
  return env;
}

async function setupHostedRuntime() {
  const env = setupRuntime();
  const { config } = createLazyEntity('Approval Entity', [payer], 1n, jurisdiction);
  await applyRuntimeTx(
    env,
    createTestEntityImportRuntimeTx(env, {
      entityId,
      signerId: payer,
      data: { config, isProposer: true },
    }),
  );
  return env;
}

function signApproval(signer: Wallet, nonce: number, spender = jurisdiction.depositoryAddress, units = amount) {
  return signer.signTransaction({
    type: 2,
    chainId: jurisdiction.chainId,
    nonce,
    to: token,
    gasLimit: 60_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    data: walletApprovalAbi.encodeFunctionData('approve', [spender, units]),
  });
}

describe('Runtime wallet approval', () => {
  test('native CLI records its own wire and can advance the payer nonce', async () => {
    const env = setupRuntime();
    const nativePayer = new Wallet(hexlify(deriveSignerKeySync(technicalSeed, '1')));
    const first = await signApproval(nativePayer, 2);
    const next = await signApproval(nativePayer, 3);
    expect(env.runtimeId).toBe(nativePayer.address.toLowerCase());
    await expect(applyRuntimeTx(env, createEvmWalletApprovalTx(await signApproval(wallet, 2)))).rejects.toThrow(
      'EVM_WALLET_APPROVAL_OWNER_OR_STACK_MISMATCH',
    );
    expect(readEvmWalletApproval(env, jurisdiction.chainId)).toBeNull();
    await applyRuntimeTx(env, createEvmWalletApprovalTx(first));
    await applyRuntimeTx(env, createEvmWalletApprovalTx(next));
    await expect(applyRuntimeTx(env, createEvmWalletApprovalTx(first))).rejects.toThrow(
      'EVM_WALLET_APPROVAL_NONCE_ALREADY_RECORDED',
    );
    expect(readEvmWalletApproval(env, jurisdiction.chainId)).toMatchObject({
      rawTransaction: next,
      payer: env.runtimeId,
      nonce: 3,
      hosted: undefined,
    });
  });

  test('accepts hosted EOA authority through local admission and restores the exact record on replay', async () => {
    const live = await setupHostedRuntime();
    const restored = await setupHostedRuntime();
    const raw = await signApproval(wallet, 0);
    const tx = createEvmWalletApprovalTx(raw, authority);
    const stored = encodeBuffer(tx, { omitSymbolKeys: true });
    const serialized = validateRuntimeTx(decodeBuffer(stored), 'TEST_RUNTIME_TX');
    expect(live.runtimeId).not.toBe(payer);
    await expect(applyRuntimeTx(live, serialized)).rejects.toThrow('EVM_WALLET_APPROVAL_EXTERNAL_INPUT');
    expect(readEvmWalletApproval(live, jurisdiction.chainId)).toBeNull();

    await applyRuntimeTx(live, tx);
    await applyRuntimeTx(restored, serialized, { isReplay: true });
    const record = readEvmWalletApproval(restored, jurisdiction.chainId);
    expect(record).toMatchObject({
      rawTransaction: raw,
      hash: keccak256(raw),
      payer,
      nonce: 0,
      token,
      spender: jurisdiction.depositoryAddress,
      amount,
      hosted: authority,
    });
    expect(readEvmWalletApproval(live, jurisdiction.chainId)).toEqual(record);
    expect(committedAttemptHashes(restored).get(evmAttemptSlot(jurisdiction.chainId, payer, 0))).toEqual([
      keccak256(raw),
    ]);
    const evmWalletApprovals = restored.infrastructure?.evmWalletApprovals;
    expect(() => validateDurableRuntimeState({ evmWalletApprovals }, 'TEST_RUNTIME_STATE')).not.toThrow();
    await applyRuntimeTx(restored, serialized, { isReplay: true });
    expect(restored.infrastructure?.evmWalletApprovals).toBe(evmWalletApprovals);
  });

  test('keeps the original approval across payer, stack, Entity, run, nonce and wire conflicts', async () => {
    const env = await setupHostedRuntime();
    const raw = await signApproval(wallet, 1);
    const otherWallet = new Wallet(`0x${'02'.repeat(32)}`);
    const unauthorized = [
      createEvmWalletApprovalTx(await signApproval(otherWallet, 1), authority),
      createEvmWalletApprovalTx(await signApproval(wallet, 1, token), authority),
      createEvmWalletApprovalTx(raw, {
        ...authority,
        entityId: generateLazyEntityId([otherWallet.address], 1n).toLowerCase(),
      }),
    ];
    for (const tx of unauthorized) {
      await expect(applyRuntimeTx(env, tx)).rejects.toThrow('EVM_WALLET_APPROVAL_OWNER_OR_STACK_MISMATCH');
      expect(readEvmWalletApproval(env, jurisdiction.chainId)).toBeNull();
    }

    await applyRuntimeTx(env, createEvmWalletApprovalTx(raw, authority));
    const committed = env.infrastructure?.evmWalletApprovals;
    for (const tx of [
      createEvmWalletApprovalTx(raw, { ...authority, runId: 'different-run' }),
      createEvmWalletApprovalTx(await signApproval(wallet, 2), authority),
      createEvmWalletApprovalTx(await signApproval(wallet, 1, jurisdiction.depositoryAddress, amount + 1n), authority),
    ]) {
      await expect(applyRuntimeTx(env, tx)).rejects.toThrow('EVM_WALLET_APPROVAL_NONCE_ALREADY_RECORDED');
      expect(env.infrastructure?.evmWalletApprovals).toBe(committed);
    }
  });
});
