import { toEntityId } from '../../../../protocol/identity';
import { ethers, type Signer } from 'ethers';
import type { Depository, EntityRegistry } from '../../../../../jurisdictions/typechain-types/index.ts';
import {
  assertEntityRegistryActionJTxBinding,
  assertEntityRegistryActionResolutionReceipt,
} from '../../../../entity/entity-registry-action';

import type { JTx } from '../../../../types/jurisdiction-runtime';
import { classifyJAdapterFailure, makeJAdapterFailureResult } from '../../../../protocol/errors/j-adapter-failure';
import { simulationFailure } from './rpc-batch-preflight';
import { parseReceiptLogsToJEvents } from '../../../machine/events/log-decoder';
import { eventCarriers, type FeeOverrides, type RpcReceipt } from '../rpc-boundary';
import type { JEvent, JSubmitResult } from '../../types';
import { hashBoardProposalHankoPayload } from '../../../../hanko/onchain-domain';
import { assertChainHankoShape, compactHankoForChain } from '../../../../hanko/short';

type EntityRegistryJTx = Extract<
  JTx,
  {
    type: 'entityRegistryTransfer' | 'entityRegistryReleaseControlShares' | 'entityRegistryCancelAction';
  }
>;
type ControlBoardProposalJTx = Extract<JTx, { type: 'entityRegistryProposeControlBoard' }>;
type ActivateBoardJTx = Extract<JTx, { type: 'entityRegistryActivateBoard' }>;

export type RpcEntityRegistrySubmitContext = {
  chainId: number;
  watchOnly: boolean;
  signer: Signer;
  entityRegistry: EntityRegistry;
  depository: Depository;
  getDepositoryAddress(): Promise<string>;
  getEntityRegistryAddress(): Promise<string>;
  signerForPrivateKey(privateKey: string): Promise<Signer>;
  readActionReceipt(entityId: string, actionNonce: bigint): Promise<JEvent | null>;
  runSerializedFor<T>(signer: Signer, work: () => Promise<T>): Promise<T>;
  estimateGas(estimate: () => Promise<bigint>): Promise<bigint>;
  send(
    signer: Signer,
    label: string,
    submit: (nonce: number, feeOverrides: FeeOverrides) => Promise<unknown>,
  ): Promise<RpcReceipt>;
};

type EntityRegistryActionCall = {
  staticCall(): Promise<unknown>;
  estimateGas(): Promise<bigint>;
  send(nonce: number, feeOverrides: FeeOverrides, gasLimit: bigint): Promise<unknown>;
};

const createActionCall = (
  contract: EntityRegistry,
  jTx: EntityRegistryJTx,
  hankoSignature: string,
): EntityRegistryActionCall => {
  const { intent } = jTx.data;
  if (intent.payload.kind === 'entityTransferTokens') {
    const args = [
      intent.entityNumber,
      intent.payload.transfer.to,
      intent.payload.transfer.tokenId,
      intent.payload.transfer.amount,
      hankoSignature,
    ] as const;
    return {
      staticCall: () => contract.entityTransferTokens.staticCall(...args),
      estimateGas: () => contract.entityTransferTokens.estimateGas(...args),
      send: (nonce, feeOverrides, gasLimit) =>
        contract.entityTransferTokens(...args, {
          gasLimit,
          nonce,
          ...feeOverrides,
        }),
    };
  }
  if (intent.payload.kind === 'releaseControlShares') {
    const args = [
      intent.entityNumber,
      intent.payload.release.recipientAddress,
      intent.payload.release.controlAmount,
      intent.payload.release.dividendAmount,
      intent.payload.release.purpose,
      hankoSignature,
    ] as const;
    return {
      staticCall: () => contract.releaseControlShares.staticCall(...args),
      estimateGas: () => contract.releaseControlShares.estimateGas(...args),
      send: (nonce, feeOverrides, gasLimit) =>
        contract.releaseControlShares(...args, {
          gasLimit,
          nonce,
          ...feeOverrides,
        }),
    };
  }
  const args = [
    intent.entityNumber,
    intent.payload.cancel.cancelledActionHash,
    intent.payload.cancel.cancelledActionKind,
    hankoSignature,
  ] as const;
  return {
    staticCall: () => contract.cancelEntityRegistryAction.staticCall(...args),
    estimateGas: () => contract.cancelEntityRegistryAction.estimateGas(...args),
    send: (nonce, feeOverrides, gasLimit) =>
      contract.cancelEntityRegistryAction(...args, {
        gasLimit,
        nonce,
        ...feeOverrides,
      }),
  };
};

export const submitEntityRegistryAction = async (
  context: RpcEntityRegistrySubmitContext,
  jTx: EntityRegistryJTx,
  signerPrivateKey: Uint8Array | undefined,
): Promise<JSubmitResult> => {
  const { intent } = jTx.data;
  if (!jTx.data.hankoSignature) {
    return {
      success: false,
      error: `ENTITY_REGISTRY_ACTION_CONSENSUS_HANKO_MISSING:` + toEntityId(jTx.entityId),
    };
  }
  try {
    assertChainHankoShape(jTx.data.hankoSignature);
    // Lazy single-signer entities submit the 65-byte form; everything else
    // keeps the certified envelope. Submission boundary only.
    const hankoSignature = compactHankoForChain(jTx.data.hankoSignature, intent.actionHash);
    if (context.watchOnly && !signerPrivateKey) {
      throw new Error('JADAPTER_WATCH_ONLY_SIGNER_REQUIRED:entityRegistryAction');
    }
    const signer =
      context.watchOnly && signerPrivateKey
        ? await context.signerForPrivateKey(ethers.hexlify(signerPrivateKey))
        : context.signer;
    const contract = context.entityRegistry.connect(signer);
    assertEntityRegistryActionJTxBinding(jTx, {
      chainId: context.chainId,
      entityRegistryAddress: await context.getEntityRegistryAddress(),
      depositoryAddress: await context.getDepositoryAddress(),
    });
    return await context.runSerializedFor(signer, async () => {
      const chainNonce = await context.entityRegistry.entityActionNonces(intent.entityId);
      if (chainNonce >= intent.actionNonce) {
        const receipt = await context.readActionReceipt(intent.entityId, intent.actionNonce);
        if (!receipt) {
          throw new Error(
            `ENTITY_REGISTRY_ACTION_NONCE_CONSUMED_WITHOUT_RECEIPT:` +
              `${intent.entityId}:${intent.actionNonce}:${chainNonce}`,
          );
        }
        assertEntityRegistryActionResolutionReceipt(intent, receipt);
        return {
          success: true,
          txHash: receipt.transactionHash,
          blockNumber: receipt.blockNumber,
          events: [receipt],
        };
      }
      if (chainNonce + 1n !== intent.actionNonce) {
        throw new Error(`ENTITY_REGISTRY_ACTION_CHAIN_NONCE_MISMATCH:` + `${intent.actionNonce}:${chainNonce + 1n}`);
      }

      const action = createActionCall(contract, jTx, hankoSignature);
      try {
        await action.staticCall();
      } catch (error) {
        return simulationFailure(error, { message: `EntityRegistry action staticCall failed: ${classifyJAdapterFailure(error).message}` });
      }
      const gasLimit = await context.estimateGas(action.estimateGas);
      const receipt = await context.send(signer, `EntityRegistry.${intent.payload.kind}`, (nonce, feeOverrides) =>
        action.send(nonce, feeOverrides, gasLimit),
      );
      const events = parseReceiptLogsToJEvents(receipt, eventCarriers(context.depository, context.entityRegistry));
      const exact = events.filter(
        event => event.name === 'EntityRegistryActionExecuted' || event.name === 'EntityRegistryActionCancelled',
      );
      const [exactEvent] = exact;
      if (exact.length !== 1 || !exactEvent) {
        throw new Error(`ENTITY_REGISTRY_ACTION_RECEIPT_COUNT_INVALID:${exact.length}`);
      }
      assertEntityRegistryActionResolutionReceipt(intent, exactEvent);
      return {
        success: true,
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        events,
      };
    });
  } catch (error) {
    return makeJAdapterFailureResult(error);
  }
};

export const submitControlBoardProposal = async (
  context: RpcEntityRegistrySubmitContext,
  jTx: ControlBoardProposalJTx,
  signerPrivateKey: Uint8Array | undefined,
): Promise<JSubmitResult> => {
  try {
    if (context.watchOnly && !signerPrivateKey) {
      throw new Error('JADAPTER_WATCH_ONLY_SIGNER_REQUIRED:controlBoardProposal');
    }
    const authority: 0 | 1 = jTx.data.authority ?? 1;
    const expectedHash = hashBoardProposalHankoPayload(
      {
        chainId: context.chainId,
        entityRegistryAddress: await context.getEntityRegistryAddress(),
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
    const signer = context.watchOnly && signerPrivateKey
      ? await context.signerForPrivateKey(ethers.hexlify(signerPrivateKey))
      : context.signer;
    const contract = context.entityRegistry.connect(signer);
    return await context.runSerializedFor(signer, async () => {
      const chainNonce = authority === 0
        ? await context.entityRegistry.boardActionNonces(jTx.data.targetEntityId)
        : await context.entityRegistry.controlActionNonces(jTx.data.targetEntityId);
      if (chainNonce >= jTx.data.actionNonce) {
        const entity = await context.entityRegistry.entities(jTx.data.targetEntityId);
        const proposed = String(entity.proposedBoardHash).toLowerCase();
        const current = String(entity.currentBoardHash).toLowerCase();
        if (chainNonce === jTx.data.actionNonce &&
            (proposed === jTx.data.newBoardHash.toLowerCase() || current === jTx.data.newBoardHash.toLowerCase())) {
          return { success: true };
        }
        throw new Error(`CONTROL_BOARD_PROPOSAL_CHAIN_NONCE_CONSUMED:${jTx.data.actionNonce}:${chainNonce}`);
      }
      if (chainNonce + 1n !== jTx.data.actionNonce) {
        throw new Error(`CONTROL_BOARD_PROPOSAL_CHAIN_NONCE_MISMATCH:${jTx.data.actionNonce}:${chainNonce + 1n}`);
      }
      // proposeBoard reverts BoardNotCommitted unless commitBoard(encodedBoard)
      // validated the preimage (registration auto-commits) or the hash is one of
      // the entity's retired boards. The JTx carries only the hash, so name it.
      if (!(await context.entityRegistry.committedBoards(jTx.data.newBoardHash))) {
        const entity = await context.entityRegistry.entities(jTx.data.targetEntityId);
        const hash = jTx.data.newBoardHash.toLowerCase();
        if (
          String(entity.previousBoardHash).toLowerCase() !== hash &&
          String(entity.previousBoardHash2).toLowerCase() !== hash
        ) {
          throw new Error(`BOARD_NOT_COMMITTED:${jTx.data.newBoardHash}`);
        }
      }
      const args = [jTx.data.targetEntityId, jTx.data.newBoardHash, authority, hankos] as const;
      try {
        await contract.proposeBoard.staticCall(...args);
      } catch (error) {
        return simulationFailure(error, { message: `Board proposal staticCall failed: ${classifyJAdapterFailure(error).message}` });
      }
      const gasLimit = await context.estimateGas(() => contract.proposeBoard.estimateGas(...args));
      const label = authority === 0 ? 'EntityRegistry.proposeBoard.BOARD' : 'EntityRegistry.proposeBoard.CONTROL';
      const receipt = await context.send(signer, label,
        (nonce, feeOverrides) => contract.proposeBoard(...args, { gasLimit, nonce, ...feeOverrides }));
      return {
        success: true,
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        events: parseReceiptLogsToJEvents(receipt, eventCarriers(context.depository, context.entityRegistry)),
      };
    });
  } catch (error) {
    return makeJAdapterFailureResult(error);
  }
};

export const submitBoardActivation = async (
  context: RpcEntityRegistrySubmitContext,
  jTx: ActivateBoardJTx,
  signerPrivateKey: Uint8Array | undefined,
): Promise<JSubmitResult> => {
  try {
    if (context.watchOnly && !signerPrivateKey) {
      throw new Error('JADAPTER_WATCH_ONLY_SIGNER_REQUIRED:activateBoard');
    }
    const signer = context.watchOnly && signerPrivateKey
      ? await context.signerForPrivateKey(ethers.hexlify(signerPrivateKey))
      : context.signer;
    const contract = context.entityRegistry.connect(signer);
    return await context.runSerializedFor(signer, async () => {
      const entity = await context.entityRegistry.entities(jTx.data.targetEntityId);
      if (String(entity.proposedBoardHash).toLowerCase() === ethers.ZeroHash) return { success: true };
      try {
        await contract.activateBoard.staticCall(jTx.data.targetEntityId);
      } catch (error) {
        return simulationFailure(error, { message: `board activation staticCall failed: ${classifyJAdapterFailure(error).message}` });
      }
      const gasLimit = await context.estimateGas(() =>
        contract.activateBoard.estimateGas(jTx.data.targetEntityId));
      const receipt = await context.send(signer, 'EntityRegistry.activateBoard',
        (nonce, feeOverrides) => contract.activateBoard(jTx.data.targetEntityId, {
          gasLimit,
          nonce,
          ...feeOverrides,
        }));
      return {
        success: true,
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        events: parseReceiptLogsToJEvents(
          receipt,
          eventCarriers(context.depository, context.entityRegistry),
        ),
      };
    });
  } catch (error) {
    return makeJAdapterFailureResult(error);
  }
};
