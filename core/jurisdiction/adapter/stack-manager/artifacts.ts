// Plain Node loads this file for the deployment scripts, so the import names its extension.
import { gasLimitWithinCap, transactionGasCap } from '../chain-ids.ts';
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
  entityRegistryOps: artifact('EntityRegistryOps'),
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

type DeployChain = Readonly<{ chainId: number; blockGasLimit: bigint }>;
type DeployGasRow = Readonly<{ unit: string; gas: bigint; gasLimit: bigint; cap: bigint; percentOfCap: string }>;

/**
 * Invariant: no creation transaction is sent unless every unit of the stack
 * fits one transaction on the target chain (transactionGasCap), and each is
 * then sent with the gas limit computed here (gasLimitWithinCap), so the
 * transaction that is sent is the one that was checked.
 * Counterexample: Tempo charges 1,000 gas per code byte, so a unit estimated
 * at 31M would be refused by the chain after the earlier units were paid for.
 */
export const checkDeployGas = (
  { chainId, blockGasLimit }: DeployChain,
  estimates: readonly Readonly<{ unit: string; gas: bigint }>[],
): DeployGasRow[] => {
  const cap = transactionGasCap(chainId, blockGasLimit);
  return estimates.map(({ unit, gas }) => {
    if (gas <= 0n) throw new Error(`STACK_DEPLOY_GAS_ESTIMATE_INVALID:${unit}:${gas}`);
    if (gas > cap) {
      throw new Error(`STACK_DEPLOY_GAS_OVER_CAP:unit=${unit}:estimate=${gas}:cap=${cap}:chainId=${chainId}`);
    }
    const tenths = (gas * 1000n + cap / 2n) / cap;
    return { unit, gas, gasLimit: gasLimitWithinCap({ estimate: gas, cap }), cap, percentOfCap: `${tenths / 10n}.${tenths % 10n}` };
  });
};

/**
 * Estimates the creation transactions in order and checks each as it arrives,
 * so an over-cap unit is reported even when a later estimate would fail.
 * Nothing is sent.
 */
export const preflightDeployGas = async (
  chain: DeployChain,
  units: readonly Readonly<{ unit: string; data: string }>[],
  estimateGas: (data: string) => Promise<bigint>,
): Promise<DeployGasRow[]> => {
  const rows: DeployGasRow[] = [];
  for (const { unit, data } of units) rows.push(...checkDeployGas(chain, [{ unit, gas: await estimateGas(data) }]));
  return rows;
};

export const describeDeployGas = ({ unit, gas, gasLimit, cap, percentOfCap }: DeployGasRow): string =>
  `${unit}: estimate ${gas} gas = ${percentOfCap}% of the ${cap} per-transaction cap, sent with ${gasLimit}`;
