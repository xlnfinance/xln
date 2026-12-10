import type { RuntimeTx } from '../types';

type CommandMarkerTx = Extract<RuntimeTx, { type: 'recordRuntimeAdapterCommand' }>;
const LOCAL_RUNTIME_ADAPTER_COMMAND = Symbol('xln.local-runtime-adapter-command');

const isRecord = (value: unknown): value is Record<PropertyKey, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const markLocalRuntimeAdapterCommandTx = <T extends CommandMarkerTx>(tx: T): T => {
  if (!isRecord(tx) || tx.type !== 'recordRuntimeAdapterCommand') {
    throw new Error('RADAPTER_COMMAND_RUNTIME_TX_UNAUTHORIZED');
  }
  Object.defineProperty(tx, LOCAL_RUNTIME_ADAPTER_COMMAND, { value: true });
  return tx;
};

export const assertRuntimeAdapterCommandTxAuthorized = (
  tx: RuntimeTx,
  replay: boolean,
): void => {
  if (typeof replay !== 'boolean') {
    throw new Error('RADAPTER_COMMAND_RUNTIME_TX_UNAUTHORIZED');
  }
  if (!isRecord(tx)) {
    throw new Error('RADAPTER_COMMAND_RUNTIME_TX_UNAUTHORIZED');
  }
  if (tx.type !== 'recordRuntimeAdapterCommand') return;
  if (
    replay
    || (
      Object.prototype.hasOwnProperty.call(tx, LOCAL_RUNTIME_ADAPTER_COMMAND)
      && (tx as CommandMarkerTx & { [LOCAL_RUNTIME_ADAPTER_COMMAND]?: boolean })[
        LOCAL_RUNTIME_ADAPTER_COMMAND
      ] === true
    )
  ) return;
  throw new Error('RADAPTER_COMMAND_RUNTIME_TX_UNAUTHORIZED');
};
