import type { RuntimeTx } from '../../types';

type RegistrationRuntimeTx = Extract<
  RuntimeTx,
  { type: 'recordNumberedRegistrationIntent' | 'resolveNumberedRegistrationIntent' | 'replaceNumberedRegistrationIntent' }
>;

const LOCAL_NUMBERED_REGISTRATION = Symbol('xln.local-numbered-registration');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNumberedRegistrationRuntimeTxType = (type: unknown): boolean =>
  type === 'recordNumberedRegistrationIntent' ||
  type === 'resolveNumberedRegistrationIntent' ||
  type === 'replaceNumberedRegistrationIntent';

export const markLocalNumberedRegistrationTx = <T extends RegistrationRuntimeTx>(tx: T): T => {
  if (!isRecord(tx) || !isNumberedRegistrationRuntimeTxType(tx.type)) {
    throw new Error('NUMBERED_REGISTRATION_EXTERNAL_RUNTIME_TX_REJECTED');
  }
  Object.defineProperty(tx, LOCAL_NUMBERED_REGISTRATION, { value: true, enumerable: false });
  return tx;
};

export const assertNumberedRegistrationTxAuthorized = (
  tx: RuntimeTx,
  replay: boolean,
): void => {
  if (!isRecord(tx)) {
    throw new Error('NUMBERED_REGISTRATION_EXTERNAL_RUNTIME_TX_REJECTED');
  }
  if (!isNumberedRegistrationRuntimeTxType(tx.type)) {
    return;
  }
  if (typeof replay !== 'boolean') {
    throw new Error('NUMBERED_REGISTRATION_EXTERNAL_RUNTIME_TX_REJECTED');
  }
  if (
    replay === true ||
    (Object.prototype.hasOwnProperty.call(tx, LOCAL_NUMBERED_REGISTRATION) &&
      (tx as RegistrationRuntimeTx & { [LOCAL_NUMBERED_REGISTRATION]?: unknown })[
        LOCAL_NUMBERED_REGISTRATION
      ] === true)
  ) {
    return;
  }
  throw new Error('NUMBERED_REGISTRATION_EXTERNAL_RUNTIME_TX_REJECTED');
};
