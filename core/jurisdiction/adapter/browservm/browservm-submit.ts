import { toEntityId } from '../../../protocol/identity';
import { hashHashLadderReveal } from '../../../protocol/htlc/target-reveal';

import { compactHankoForChain } from '../../../hanko/short';
import { batchOpCount, isBatchEmpty } from '../../machine/batch';
import { assertSealedJBatchBinding } from '../../machine/batch/sealed-batch';
import { assertEntityRegistryActionJTxBinding } from '../../../entity/entity-registry-action';
import type { JTx } from '../../../types/jurisdiction-runtime';
import type { BrowserVMProvider } from './browservm-provider';
import type { JAdapter, JAdapterAddresses, JBatchReceipt, JEvent, JSubmitResult } from '../types';
import { makeJAdapterFailureResult } from '../../../protocol/errors/j-adapter-failure';
import { submitDebtEnforcement, submitMint } from '../rpc/write/rpc-submit-basic';
import { hashBoardProposalHankoPayload } from '../../../hanko/onchain-domain';

type BrowserVmSubmitContext = {
  chainId: number;
  addresses: JAdapterAddresses;
  browserVM: BrowserVMProvider;
};

type SubmitOptions = Parameters<JAdapter['submitTx']>[1];

export const receiptFromEvents = (events: JEvent[]): JBatchReceipt => {
  const [firstEvent] = events;
  if (!firstEvent) {
    throw new Error('J_ADAPTER_RECEIPT_EVENTS_EMPTY');
  }
  const txHash = firstEvent.transactionHash;
  const blockNumber = events.reduce((maximum, event) => Math.max(maximum, event.blockNumber), 0);
  if (!txHash || txHash === '0x' || blockNumber < 1) {
    throw new Error(`J_ADAPTER_RECEIPT_COORDINATES_INVALID:${txHash}:${blockNumber}`);
  }
  return { txHash, blockNumber, events };
};

type EntityRegistryJTx = Extract<
  JTx,
  {
    type: 'entityRegistryTransfer' | 'entityRegistryReleaseControlShares' | 'entityRegistryCancelAction';
  }
>;

const submitEntityRegistryAction = async (
  context: BrowserVmSubmitContext,
  jTx: EntityRegistryJTx,
): Promise<JSubmitResult> => {
  if (!jTx.data.hankoSignature) {
    return {
      success: false,
      error: `ENTITY_REGISTRY_ACTION_CONSENSUS_HANKO_MISSING:${toEntityId(jTx.entityId)}`,
    };
  }
  try {
    assertEntityRegistryActionJTxBinding(jTx, {
      chainId: context.chainId,
      entityRegistryAddress: context.addresses.entityRegistry,
      depositoryAddress: context.addresses.depository,
    });
    // Consensus certifies full envelopes; the chain accepts the 65-byte form for
    // a lazy single-signer entity, so compact at the submission boundary only.
    const hankoData = compactHankoForChain(jTx.data.hankoSignature, jTx.data.intent.actionHash);
    const events = await context.browserVM.submitEntityRegistryAction(jTx.data.intent, hankoData, {
      entityId: toEntityId(jTx.entityId),
      kind:
        jTx.type === 'entityRegistryTransfer'
          ? 'entityTransferTokens'
          : jTx.type === 'entityRegistryReleaseControlShares'
            ? 'releaseControlShares'
            : 'cancelPendingAction',
    });
    const receipt = receiptFromEvents(events);
    return {
      success: true,
      txHash: receipt.txHash,
      blockNumber: receipt.blockNumber,
      events,
    };
  } catch (error) {
    return makeJAdapterFailureResult(error);
  }
};

const submitControlBoardProposal = async (
  context: BrowserVmSubmitContext,
  jTx: Extract<JTx, { type: 'entityRegistryProposeControlBoard' }>,
): Promise<JSubmitResult> => {
  try {
    const authority = jTx.data.authority ?? 1;
    const expectedHash = hashBoardProposalHankoPayload(
      {
        chainId: context.chainId,
        entityRegistryAddress: context.addresses.entityRegistry,
        boardEpoch: jTx.data.boardEpoch,
      },
      {
        entityId: jTx.data.targetEntityId,
        newBoardHash: jTx.data.newBoardHash,
        authority,
        actionNonce: jTx.data.actionNonce,
      },
    ).toLowerCase();
    if (expectedHash !== jTx.data.proposalHash.toLowerCase()) {
      throw new Error(`CONTROL_BOARD_PROPOSAL_HASH_MISMATCH:${jTx.data.proposalHash}:${expectedHash}`);
    }
    const hankos = jTx.data.supporterVotes.map((vote) => {
      if (!vote.hankoSignature) throw new Error(`CONTROL_BOARD_PROPOSAL_HANKO_MISSING:${vote.entityId}`);
      return vote.hankoSignature;
    });
    const events = await context.browserVM.submitControlBoardProposal(
      jTx.data.targetEntityId,
      jTx.data.newBoardHash,
      hankos,
      authority,
    );
    const receipt = receiptFromEvents(events);
    return { success: true, txHash: receipt.txHash, blockNumber: receipt.blockNumber, events };
  } catch (error) {
    return makeJAdapterFailureResult(error);
  }
};

const submitBatch = async (
  context: BrowserVmSubmitContext,
  jTx: Extract<JTx, { type: 'batch' }>,
  options: SubmitOptions,
): Promise<JSubmitResult> => {
  try {
    assertSealedJBatchBinding(jTx, {
      chainId: context.chainId,
      depositoryAddress: context.addresses.depository,
    });
  } catch (error) {
    return makeJAdapterFailureResult(error);
  }
  const batchData = jTx.data;
  const batch = batchData.batch;
  if (isBatchEmpty(batch)) return { success: true };
  try {
    const externalBatch = batch.externalTokenToReserve.length > 0;
    const hankoData = compactHankoForChain(batchData.hankoSignature, batchData.batchHash);
    const entityId = toEntityId(jTx.entityId);
    const events =
      externalBatch && options.signerPrivateKey
        ? await context.browserVM.processBatchAs(
            entityId,
            batchData.encodedBatch,
            hankoData,
            BigInt(batchData.entityNonce),
            options.signerPrivateKey,
          )
        : await context.browserVM.processBatch(
            entityId,
            batchData.encodedBatch,
            hankoData,
            BigInt(batchData.entityNonce),
          );
    const receipt = receiptFromEvents(events);
    console.log(`✅ [JAdapter:browservm] Batch executed (${batchOpCount(batch)} ops) block=${receipt.blockNumber}`);
    return {
      success: true,
      txHash: receipt.txHash,
      blockNumber: receipt.blockNumber,
      events,
    };
  } catch (error) {
    return makeJAdapterFailureResult(error);
  }
};

export const createBrowserVmSubmitTx =
  (context: BrowserVmSubmitContext): JAdapter['submitTx'] =>
  async (jTx, options) => {
    if (typeof options.timestamp === 'number') {
      context.browserVM.setBlockTimestamp(options.timestamp);
    }
    if (jTx.type === 'mint') {
      return submitMint(jTx, true, (entityId, tokenId, amount) =>
        context.browserVM.debugFundReserves(entityId, tokenId, amount),
      );
    }
    if (jTx.type === 'debtEnforcement') {
      return submitDebtEnforcement(jTx, (entityId, tokenId, maxIterations) =>
        context.browserVM.enforceDebts(entityId, tokenId, maxIterations),
      );
    }
    if (
      jTx.type === 'entityRegistryTransfer' ||
      jTx.type === 'entityRegistryReleaseControlShares' ||
      jTx.type === 'entityRegistryCancelAction'
    ) {
      return submitEntityRegistryAction(context, jTx);
    }
    if (jTx.type === 'entityRegistryProposeControlBoard') {
      return submitControlBoardProposal(context, jTx);
    }
    if (jTx.type === 'entityRegistryActivateBoard') {
      try {
        const events = await context.browserVM.activateBoard(jTx.data.targetEntityId);
        const receipt = receiptFromEvents(events);
        return { success: true, txHash: receipt.txHash, blockNumber: receipt.blockNumber, events };
      } catch (error) {
        return makeJAdapterFailureResult(error);
      }
    }
    if (jTx.type === 'hashLadderReveal') {
      try {
        const expected = hashHashLadderReveal(context.chainId, context.addresses.depository, jTx.entityId, jTx.data.registration);
        if (expected !== jTx.data.revealHash || !jTx.data.hankoSignature) throw new Error('TARGET_REVEAL_AUTHORITY_INVALID');
        const result = await context.browserVM.submitTargetReveal(jTx.entityId, jTx.data.registration,
          compactHankoForChain(jTx.data.hankoSignature, expected));
        return { success: true, ...result };
      } catch (error) { return makeJAdapterFailureResult(error); }
    }
    if (jTx.type === 'batch') return submitBatch(context, jTx, options);
    const unhandled: never = jTx;
    return {
      success: false,
      error: `Unhandled JTx type: ${(unhandled as { type?: string }).type}`,
    };
  };
