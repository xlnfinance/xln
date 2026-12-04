import type { RuntimeTx } from '../types';

type RetryActionTx = Extract<RuntimeTx, { type: 'retryEntityRegistryAction' }>;
type RecordActionResultTx = Extract<RuntimeTx, { type: 'recordEntityRegistryActionSubmitResult' }>;
const LOCAL_ACTION_SUBMIT_RUNTIME_TX = Symbol.for('xln.runtime.entity-registry-action-submit.local');

export const markLocalEntityRegistryActionRuntimeTx = <T extends RetryActionTx | RecordActionResultTx>(
  tx: T,
): T => {
  Object.defineProperty(tx, LOCAL_ACTION_SUBMIT_RUNTIME_TX, { value: true, enumerable: false });
  return tx;
};

export const assertEntityRegistryActionRuntimeTxAuthorized = (
  runtimeTx: RuntimeTx,
  replay: boolean,
): void => {
  if (
    runtimeTx.type !== 'retryEntityRegistryAction' &&
    runtimeTx.type !== 'recordEntityRegistryActionSubmitResult'
  ) return;
  if (
    replay ||
    (runtimeTx as RuntimeTx & { [LOCAL_ACTION_SUBMIT_RUNTIME_TX]?: boolean })[LOCAL_ACTION_SUBMIT_RUNTIME_TX]
  ) return;
  throw new Error('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
};
