import type { RuntimeTx } from '../types';

type RetryActionTx = Extract<RuntimeTx, { type: 'retryEntityRegistryAction' }>;
type RecordActionResultTx = Extract<RuntimeTx, { type: 'recordEntityRegistryActionSubmitResult' }>;
const LOCAL_ACTION_SUBMIT_RUNTIME_TX = Symbol('xln.runtime.entity-registry-action-submit.local');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isEntityRegistryActionRuntimeTxType = (type: unknown): boolean =>
  type === 'retryEntityRegistryAction' || type === 'recordEntityRegistryActionSubmitResult';

export const markLocalEntityRegistryActionRuntimeTx = <T extends RetryActionTx | RecordActionResultTx>(
  tx: T,
): T => {
  if (!isRecord(tx) || !isEntityRegistryActionRuntimeTxType(tx.type)) {
    throw new Error('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
  }
  Object.defineProperty(tx, LOCAL_ACTION_SUBMIT_RUNTIME_TX, { value: true, enumerable: false });
  return tx;
};

export const assertEntityRegistryActionRuntimeTxAuthorized = (
  runtimeTx: RuntimeTx,
  replay: boolean,
): void => {
  if (!isRecord(runtimeTx)) {
    throw new Error('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
  }
  if (!isEntityRegistryActionRuntimeTxType(runtimeTx.type)) return;
  if (typeof replay !== 'boolean') {
    throw new Error('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
  }
  if (
    replay === true ||
    (Object.prototype.hasOwnProperty.call(runtimeTx, LOCAL_ACTION_SUBMIT_RUNTIME_TX) &&
      (runtimeTx as RuntimeTx & { [LOCAL_ACTION_SUBMIT_RUNTIME_TX]?: unknown })[
        LOCAL_ACTION_SUBMIT_RUNTIME_TX
      ] === true)
  ) {
    return;
  }
  throw new Error('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
};
