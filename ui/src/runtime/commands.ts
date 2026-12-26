import type { RuntimeInput } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapter, RuntimeAdapterSendResult } from '@xln/core/node/api/runtime-adapter/types';
import {
  submitRuntimeCommand,
  type RuntimeCommandExecutionOptions,
} from '@xln/frontend/lib/stores/commands/runtimeCommandBus';
import { isRuntimeCommandJournalUnlocked } from '@xln/frontend/lib/stores/commands/runtimeCommandJournalKeyring';
import { waitForObservedRemoteCommand } from '@xln/frontend/lib/stores/commands/remote-command-observation';
import { getAdapter, getEmbeddedEnv, requireAdapter } from './adapter';
import { formatMoment } from './format';
import { OPEN_AGAIN } from './local-pairing';

const formatSkewDuration = (ms: number): string => {
  const seconds = Math.max(1, Math.round(Math.abs(ms) / 1_000));
  if (seconds >= 86_400) {
    const days = Math.round(seconds / 86_400);
    return `${days} ${days === 1 ? 'day' : 'days'}`;
  }
  if (seconds >= 3_600) {
    const hours = Math.round(seconds / 3_600);
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  if (seconds >= 60) {
    const minutes = Math.round(seconds / 60);
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  }
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
};

/** Translates device-clock consensus or hello failures into one clear user sentence. */
export function formatClockFaultSentence(raw: string): string | null {
  const skew = /Hello timestamp skew too large \(([+-]?\d+)ms\)/i.exec(raw);
  if (skew) {
    const ms = Number(skew[1]);
    if (Number.isFinite(ms)) {
      return `The clock of this device is wrong by ${formatSkewDuration(ms)}. Set the correct date and time, then reload.`;
    }
  }
  const ahead = /RUNTIME_CLOCK_AHEAD:\s*env\.timestamp=(\d+)/.exec(raw);
  if (ahead) {
    const ts = Number(ahead[1]);
    if (Number.isFinite(ts) && ts > 0) {
      return `This wallet last signed with a clock that was ahead, on ${formatMoment(ts)}. It can sign again after that time.`;
    }
  }
  return null;
}

/** The j-catchup fence admits only chain joins (Runtime isJCatchupBootstrapInput). */
const isBootstrapOnlyInput = (input: RuntimeInput): boolean =>
  input.entityInputs.length === 0 &&
  (input.jInputs?.length ?? 0) === 0 &&
  input.runtimeTxs.length > 0 &&
  input.runtimeTxs.every(tx => tx.type === 'importJ' || tx.type === 'importReplica');

/** A stopped Runtime in the user's words. Settings, Connection diagnostics has the exact cause. */
export function haltSentence(): string {
  const env = getEmbeddedEnv();
  if (!env) return 'The node that runs this wallet has stopped. Its operator must restart it.';
  const cause = env.infrastructure?.fatalDebugPayload?.message ?? '';
  const clockFault = formatClockFaultSentence(cause);
  if (clockFault) return clockFault;
  if (cause.includes('QuotaExceededError')) {
    return 'This browser has no free space left, so the wallet stopped before signing anything else. Confirmed payments are saved on this device. Free some space on the disk, then reload. Do not clear the data of this site: it holds your wallet.';
  }
  return 'This wallet hit an error and stopped before signing anything else. Confirmed payments are saved on this device. Reload to continue.';
}

/** A page opens another wallet's node with a key that has an end. The page cannot renew it. */
export const ACCESS_ENDED = 'adapter-access-ended';
export const accessEndedSentence = (): string =>
  `The access of this page to your node has ended, so what you see here is no longer current. Your node keeps running and your money is safe. ${OPEN_AGAIN} Or import a new access link from your node.`;

/** A command refused before dispatch; `code` keeps the Runtime readiness reason. */
export class WalletCommandsPausedError extends Error {
  readonly code: string;
  constructor(reason: string) {
    super(
      reason === 'HALTED_REQUIRES_OPERATOR'
        ? haltSentence()
        : reason === ACCESS_ENDED
        ? accessEndedSentence()
        : reason === 'j-catchup'
        ? 'The wallet has not caught up with this network yet, so nothing was sent. Try again when the network notice at the top is gone.'
        : reason === 'persistence-fenced'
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
