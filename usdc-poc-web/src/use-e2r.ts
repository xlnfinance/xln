import { useState } from 'react';
import { commitBatch, readApproval, readBatchAttempt, signBatchCommand, verifyBatchCommand, type BatchSigningRequest } from './e2r';
import type { BatchCommand, BatchDraft, BatchOperation } from './e2r';
import { localBinding } from './hosted';
import type { HostedSession } from './hosted';
import { sendTransaction, signTyped } from './metamask';
import type { Wallet, WalletTransaction } from './metamask';

type Step =
  | { kind: 'approve' }
  | { kind: 'command'; operation: BatchOperation }
  | { kind: 'base'; operation: BatchOperation; command: BatchCommand }
  | { kind: 'manifest'; operation: BatchOperation; draft: BatchDraft }
  | { kind: 'transaction'; operation: BatchOperation; draft?: BatchDraft }
  | { kind: 'submitted'; hash: string };
type Progress = { runId: string; approvalHash?: string; step: Step };

function stepLabel(step: Step): string | null {
  const action = 'operation' in step && step.operation.kind === 'r2c' ? 'R2C' : 'deposit';
  switch (step.kind) {
    case 'approve':
      return 'Approve 1 USDC';
    case 'command':
      return `Sign ${action} command`;
    case 'base':
      return `Sign ${action} base J-prefix`;
    case 'manifest':
      switch (step.draft.signatures.length) {
        case 0:
          return `Sign ${action} Entity frame`;
        case 1:
          return `Sign ${action} batch`;
        default:
          return `Retry ${action} frame`;
      }
    case 'transaction':
      return action === 'R2C' ? 'Fund source collateral' : 'Deposit 1 USDC';
    case 'submitted':
      return null;
  }
}

export function useSourceSpend(
  session: HostedSession | null, wallet: Wallet | null,
  { r2cCounterparty, resumedE2RToken, verifyWire }: {
    r2cCounterparty?: string | undefined;
    resumedE2RToken?: string | undefined;
    verifyWire?: (step: 'approval' | 'e2r' | 'r2c', tx: WalletTransaction) => void;
  } = {},
) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const active = progress?.runId === session?.runId ? progress : null;
  const resumedOperation: BatchOperation | undefined = r2cCounterparty
    ? { kind: 'r2c', counterpartyId: r2cCounterparty }
    : resumedE2RToken ? { kind: 'e2r', tokenAddress: resumedE2RToken } : undefined;
  const step: Step = active?.step ?? (resumedOperation
    ? { kind: 'command', operation: resumedOperation }
    : { kind: 'approve' });
  const approvalHash = active?.approvalHash;

  async function approveFor(active: HostedSession, wallet: Wallet) {
    const binding = localBinding(active);
    const approved = await readApproval(active, binding);
    if (approved.status === 'awaitingTransaction') verifyWire?.('approval', approved.transaction);
    const hash = approved.status === 'awaitingTransaction'
      ? await sendTransaction(wallet, binding, approved.transaction)
      : approved.hash;
    setProgress({
      runId: active.runId,
      ...(hash && { approvalHash: hash }),
      step: { kind: 'command', operation: { kind: 'e2r', tokenAddress: approved.tokenAddress } },
    });
  }

  async function prepareCommand(active: HostedSession, wallet: Wallet, operation: BatchOperation, prepared?: BatchSigningRequest) {
    const binding = localBinding(active);
    const attempt = await readBatchAttempt(binding, operation);
    if (attempt) {
      setProgress({
        runId: active.runId,
        ...(approvalHash && { approvalHash }),
        step:
          attempt.status === 'wireCommitted'
            ? { kind: 'submitted', hash: attempt.hash }
            : { kind: 'transaction', operation },
      });
      return;
    }
    if (operation.kind === 'e2r') {
      const approved = await readApproval(active, binding);
      if (approved.status !== 'approved' || approved.tokenAddress.toLowerCase() !== operation.tokenAddress.toLowerCase()) {
        throw new Error('Waiting for the confirmed 1 USDC allowance.');
      }
    }
    const command = await signBatchCommand(active, wallet, operation, prepared);
    if (!command.jPrefix) return prepareManifest(active, wallet, operation, command);
    setProgress({
      runId: active.runId,
      ...(approvalHash && { approvalHash }),
      step: { kind: 'base', operation, command },
    });
  }

  async function prepareManifest(active: HostedSession, wallet: Wallet, operation: BatchOperation, command: BatchCommand) {
    const draft = await verifyBatchCommand(active, wallet, operation, command);
    setProgress({
      runId: active.runId,
      ...(approvalHash && { approvalHash }),
      step: { kind: 'manifest', operation, draft },
    });
  }

  async function signManifest(active: HostedSession, wallet: Wallet, operation: BatchOperation, draft: BatchDraft) {
    const binding = localBinding(active);
    const request = draft.manifest[draft.signatures.length];
    const signatures = request ? [...draft.signatures, await signTyped(wallet, binding, request)] : draft.signatures;
    const updated = { ...draft, signatures };
    const state = { runId: active.runId, ...(approvalHash && { approvalHash }) };
    setProgress({ ...state, step: { kind: 'manifest', operation, draft: updated } });
    if (signatures.length < draft.manifest.length) return;
    await commitBatch({ entityId: binding.entityId, digest: draft.digest, frameHash: draft.frameHash, signatures });
    setProgress({ ...state, step: { kind: 'transaction', operation, draft: updated } });
  }

  async function sendBatch(active: HostedSession, wallet: Wallet, operation: BatchOperation, draft?: BatchDraft) {
    const binding = localBinding(active);
    const attempt = await readBatchAttempt(binding, operation, draft);
    if (!attempt) throw new Error('Waiting for the hosted batch transaction.');
    if (attempt.status === 'awaitingTransaction') verifyWire?.(operation.kind, attempt.transaction);
    const hash =
      attempt.status === 'wireCommitted' ? attempt.hash : await sendTransaction(wallet, binding, attempt.transaction);
    setProgress({ runId: active.runId, ...(approvalHash && { approvalHash }), step: { kind: 'submitted', hash } });
  }

  async function advance(prepared?: BatchSigningRequest) {
    if (!session || !wallet || session.walletAddress !== wallet.address) {
      throw new Error('Connect the wallet bound to this run.');
    }
    switch (step.kind) {
      case 'approve':
        return approveFor(session, wallet);
      case 'command':
        return prepareCommand(session, wallet, step.operation, prepared);
      case 'base':
        return prepareManifest(session, wallet, step.operation, step.command);
      case 'manifest':
        return signManifest(session, wallet, step.operation, step.draft);
      case 'transaction':
        return sendBatch(session, wallet, step.operation, step.draft);
    }
  }

  return {
    advance,
    action: session && wallet ? stepLabel(step) : null,
    commandPending: step.kind === 'command',
    approvalHash,
    transactionHash: step.kind === 'submitted' ? step.hash : undefined,
    clearDraft() {
      if (active && (step.kind === 'base' || step.kind === 'manifest')) {
        setProgress({ ...active, step: { kind: 'command', operation: step.operation } });
      }
    },
  };
}
