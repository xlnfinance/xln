// Plain Node loads this file for the deployment scripts, so the import names its extension.
import { TRANSACTION_GAS_CAPS } from '../chain-ids.ts';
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

type DeployChain = Readonly<{ chainId: number; blockGasLimit: bigint }>;
type DeployGasRow = Readonly<{ unit: string; gas: bigint; cap: bigint; percentOfCap: string }>;

/**
 * Invariant: no creation transaction is sent unless every unit of the stack
 * fits one transaction on the target chain. The cap is the chain's published
 * per-transaction rule, and never more than its block; a chain without a
 * published rule is bounded by the block alone.
 * Counterexample: Tempo charges 1,000 gas per code byte, so a unit estimated
 * at 31M would be refused by the chain after the earlier units were paid for.
 */
export const checkDeployGas = (
  { chainId, blockGasLimit }: DeployChain,
  estimates: readonly Readonly<{ unit: string; gas: bigint }>[],
): DeployGasRow[] => {
  if (blockGasLimit <= 0n) throw new Error(`STACK_DEPLOY_BLOCK_GAS_LIMIT_INVALID:${blockGasLimit}`);
  const published = TRANSACTION_GAS_CAPS.get(chainId);
  const cap = published !== undefined && published < blockGasLimit ? published : blockGasLimit;
  return estimates.map(({ unit, gas }) => {
    if (gas <= 0n) throw new Error(`STACK_DEPLOY_GAS_ESTIMATE_INVALID:${unit}:${gas}`);
    if (gas > cap) {
      throw new Error(`STACK_DEPLOY_GAS_OVER_CAP:unit=${unit}:estimate=${gas}:cap=${cap}:chainId=${chainId}`);
    }
    const tenths = (gas * 1000n + cap / 2n) / cap;
    return { unit, gas, cap, percentOfCap: `${tenths / 10n}.${tenths % 10n}` };
  });
};

/** Estimates every creation transaction in order, then applies checkDeployGas; nothing is sent. */
export const preflightDeployGas = async (
  chain: DeployChain,
  units: readonly Readonly<{ unit: string; data: string }>[],
  estimateGas: (data: string) => Promise<bigint>,
): Promise<DeployGasRow[]> => {
  const estimates: { unit: string; gas: bigint }[] = [];
  for (const { unit, data } of units) estimates.push({ unit, gas: await estimateGas(data) });
  return checkDeployGas(chain, estimates);
};

export const describeDeployGas = ({ unit, gas, cap, percentOfCap }: DeployGasRow): string =>
  `${unit}: estimate ${gas} gas = ${percentOfCap}% of the ${cap} per-transaction cap`;
