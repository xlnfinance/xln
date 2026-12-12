import type { StackContractName } from './types';

const artifact = (contractName: string) => {
  const sourceName = `solidity/${contractName}.sol`;
  return { contractName, sourceName, path: `${sourceName}/${contractName}.json` };
};

export const STACK_ARTIFACTS = {
  account: artifact('Court'),
  depositoryOps: artifact('DepositoryOps'),
  hashLadderRegistry: artifact('HashLadderRegistry'),
  hankoVerifier: artifact('HankoVerifier'),
  entityRegistry: artifact('EntityRegistry'),
  depository: artifact('Depository'),
  clauseEvaluator: artifact('ClauseEvaluator'),
} as const satisfies Record<StackContractName, ReturnType<typeof artifact>>;

// One portability budget for EVM and TVM. Only runtime code counts, never constructor inputs.
export const EIP170_BYTES = 24_576;
export const MIN_RUNTIME_MARGIN = 500;

export const checkRuntimeSize = (name: string, code: unknown): number => {
  // Each modern solc link placeholder occupies exactly one 20-byte address.
  if (typeof code !== 'string' || !/^0x[0-9a-f]+$/i.test(code.replace(/__\$[0-9a-f]{34}\$__/gi, '0'.repeat(40))) ||
      code.length % 2 !== 0) {
    throw new Error(`STACK_RUNTIME_INVALID:${name}`);
  }
  const bytes = (code.length - 2) / 2;
  if (bytes > EIP170_BYTES - MIN_RUNTIME_MARGIN) {
    throw new Error(`STACK_RUNTIME_TOO_LARGE:${name}:bytes=${bytes}:max=${EIP170_BYTES - MIN_RUNTIME_MARGIN}`);
  }
  return bytes;
};
