import type { RuntimeInput } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapter, RuntimeAdapterSendResult } from '@xln/core/node/api/runtime-adapter/types';
import {
  submitRuntimeCommand,
  type RuntimeCommandExecutionOptions,
} from '@xln/frontend/lib/stores/commands/runtimeCommandBus';
import { isRuntimeCommandJournalUnlocked } from '@xln/frontend/lib/stores/commands/runtimeCommandJournalKeyring';
import { waitForObservedRemoteCommand } from '@xln/frontend/lib/stores/commands/remote-command-observation';
import { getAdapter, requireAdapter } from './adapter';

/** The j-catchup fence admits only chain joins (Runtime isJCatchupBootstrapInput). */
const isBootstrapOnlyInput = (input: RuntimeInput): boolean =>
  input.entityInputs.length === 0 &&
  (input.jInputs?.length ?? 0) === 0 &&
  input.runtimeTxs.length > 0 &&
  input.runtimeTxs.every(tx => tx.type === 'importJ' || tx.type === 'importReplica');

/** A command refused before dispatch; `code` keeps the Runtime readiness reason. */
export class WalletCommandsPausedError extends Error {
  readonly code: string;
  constructor(reason: string) {
    super(
      reason === 'j-catchup' || reason === 'persistence-fenced'
        ? `Wallet is syncing (${reason}). Payments open when sync completes.`
        : `Wallet commands are paused (${reason}).`,
    );
    this.name = 'WalletCommandsPausedError';
    this.code = `RUNTIME_COMMAND_NOT_READY:${reason}`;
  }
}

export type SendRuntimeInputOptions = RuntimeCommandExecutionOptions & { expectedAdapter?: RuntimeAdapter | undefined };

/** Both wallet shells use the same command identity, journal and observed frontier. */
export async function sendRuntimeInput(
  input: RuntimeInput,
  options: SendRuntimeInputOptions = {},
): Promise<RuntimeAdapterSendResult> {
  const { expectedAdapter, ...commandOptions } = options;
  const adapter = requireAdapter();
  if (expectedAdapter && adapter !== expectedAdapter) throw new Error('RUNTIME_SESSION_CHANGED');
  // One guard for every caller (buttons, Enter submits, future flows).
  // The Runtime admits bootstrap imports only during the J catch-up, never under a halt or other fence.
  if (!adapter.commandReady && !(adapter.commandReadyReason === 'j-catchup' && isBootstrapOnlyInput(input))) {
    throw new WalletCommandsPausedError(adapter.commandReadyReason ?? 'not-ready');
  }
  if (adapter.mode === 'embedded') return adapter.send(input);
  const runtimeId = adapter.runtimeId;
  const serverFingerprint = adapter.serverFingerprint;
  if (!serverFingerprint) throw new Error('REMOTE_RUNTIME_SERVER_IDENTITY_REQUIRED');
  const journalUnlocked = isRuntimeCommandJournalUnlocked(runtimeId);
  if (journalUnlocked) {
    await adapter.ensureOwnerCommandLane();
    if (getAdapter() !== adapter) throw new Error('RUNTIME_SESSION_CHANGED');
    if (adapter.commandLaneKind !== 'owner') throw new Error(`REMOTE_COMMAND_OWNER_LANE_REQUIRED:${runtimeId}`);
  }
  const submitted = await submitRuntimeCommand({
    input, runtimeId, mode: 'remote', serverFingerprint,
    nextCommandSequence: adapter.nextCommandSequence,
    initialHeight: adapter.currentHeight,
    ...(!journalUnlocked ? { remoteJournalMode: 'one-shot' as const } : {}),
    ...commandOptions,
  }, async (progress, receipt) => {
    if (getAdapter() !== adapter) throw new Error('RUNTIME_SESSION_CHANGED');
    if (receipt.commandSequence === null) throw new Error('RUNTIME_COMMAND_RECEIPT_SEQUENCE_MISSING');
    const observed = await waitForObservedRemoteCommand({
      adapter, input,
      command: { commandId: receipt.commandId, commandSequence: receipt.commandSequence },
      isCurrent: () => getAdapter() === adapter,
      accepted: progress.accepted,
    });
    await progress.observed(observed.height);
    return observed;
  });
  return submitted.result;
}
