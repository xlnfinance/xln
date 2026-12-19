import { FunctionFragment, Interface, Transaction } from 'ethers';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
} from '../../../protocol/boundary/boundary-primitives';
import type { RuntimeReplica, RuntimeTx } from '../../types';
import { getHostedWalletBindings } from './hosted-wallet-binding';

type ApprovalTx = Extract<RuntimeTx, { type: 'recordEvmWalletApproval' }>;
export type HostedApprovalAuthority = Readonly<{ runId: string; entityId: string; expiresAt: number }>;
export type EvmWalletApprovalRecord = Readonly<{ rawTransaction: string; hosted?: HostedApprovalAuthority }>;
// Native approval authority is the Runtime's own signing key. Only a hosted
// approval needs durable scope in addition to the signed transaction.
export type CommittedEvmWalletApproval = string | Readonly<{ rawTransaction: string; hosted: HostedApprovalAuthority }>;
const localApproval = Symbol('xln.local-evm-wallet-approval');
const approvalFunction = FunctionFragment.from('function approve(address spender,uint256 amount) returns(bool)');
export const walletApprovalSelector = approvalFunction.selector;
export const walletApprovalAbi = new Interface([approvalFunction]);

export const decodeEvmWalletApproval = (value: unknown, code: string) => {
  const rawTransaction = requireString(value, code);
  if (!/^0x(?:[0-9a-f]{2})+$/.test(rawTransaction) || rawTransaction.length > 1024) throw new Error(`${code}_RAW`);
  const wire = Transaction.from(rawTransaction);
  const { hash, from, to, nonce } = wire;
  const chainId = Number(wire.chainId);
  if (
    !hash ||
    !from ||
    !to ||
    wire.type !== 2 ||
    wire.value !== 0n ||
    wire.gasLimit <= 0n ||
    !Number.isSafeInteger(chainId) ||
    chainId <= 0 ||
    !Number.isSafeInteger(nonce) ||
    nonce < 0 ||
    wire.serialized !== rawTransaction ||
    wire.accessList?.length
  )
    throw new Error(`${code}_WIRE`);
  const [spender, amount]: unknown[] = walletApprovalAbi.decodeFunctionData('approve', wire.data).toArray();
  if (
    typeof spender !== 'string' ||
    typeof amount !== 'bigint' ||
    walletApprovalAbi.encodeFunctionData('approve', [spender, amount]) !== wire.data
  )
    throw new Error(`${code}_CALL`);
  return {
    rawTransaction,
    hash,
    payer: from.toLowerCase(),
    token: to.toLowerCase(),
    spender: spender.toLowerCase(),
    chainId,
    nonce,
    amount,
    wire,
  };
};

export const decodeEvmWalletApprovalRecord = (value: unknown, code: string) => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, ['rawTransaction'], ['hosted'], `${code}_FIELDS`);
  const approval = decodeEvmWalletApproval(data['rawTransaction'], code);
  if (data['hosted'] === undefined) return { ...approval, hosted: undefined };
  const hosted = requireBoundaryRecord(data['hosted'], `${code}_HOSTED`);
  requireExactBoundaryKeys(hosted, ['runId', 'entityId', 'expiresAt'], [], `${code}_HOSTED_FIELDS`);
  const runId = requireString(hosted['runId'], `${code}_RUN_ID`);
  const entityId = requireString(hosted['entityId'], `${code}_ENTITY_ID`);
  const expiresAt = requireBoundaryInteger(hosted['expiresAt'], `${code}_EXPIRES`, 1);
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(runId) || !/^0x[0-9a-f]{64}$/.test(entityId))
    throw new Error(`${code}_HOSTED_IDENTITY`);
  return { ...approval, hosted: { runId, entityId, expiresAt } };
};

export const createEvmWalletApprovalTx = (rawTransaction: string, hosted?: HostedApprovalAuthority): ApprovalTx => {
  const tx: ApprovalTx = { type: 'recordEvmWalletApproval', data: { rawTransaction, ...(hosted && { hosted }) } };
  Object.defineProperty(tx, localApproval, { value: true });
  return tx;
};

export const assertEvmWalletApprovalAuthorized = (tx: RuntimeTx, replay: boolean): void => {
  if (tx.type === 'recordEvmWalletApproval' && !replay && !Object.hasOwn(tx, localApproval))
    throw new Error('EVM_WALLET_APPROVAL_EXTERNAL_INPUT');
};

export const decodeCommittedEvmWalletApproval = (value: unknown, code: string) => {
  if (typeof value === 'string') return { ...decodeEvmWalletApproval(value, code), hosted: undefined };
  const approval = decodeEvmWalletApprovalRecord(value, code);
  if (!approval.hosted) throw new Error(`${code}_HOSTED_SCOPE_REQUIRED`);
  return approval;
};

export const readEvmWalletApproval = (env: RuntimeReplica, chainId: number) => {
  const record = env.infrastructure?.evmWalletApprovals?.get(String(chainId));
  return record === undefined ? null : decodeCommittedEvmWalletApproval(record, 'EVM_WALLET_APPROVAL_COMMITTED');
};

/** Local admission binds a verified hosted session before recording its signed
 * wire. Replay checks the same Entity authority from the previous state. A
 * different wallet, run or wire cannot take over a committed hosted slot. */
export const applyEvmWalletApproval = (env: RuntimeReplica, tx: ApprovalTx): void => {
  const approval = decodeEvmWalletApprovalRecord(tx.data, 'EVM_WALLET_APPROVAL');
  const { hosted } = approval;
  const chain = [...env.state.jReplicas.values()].find(replica => replica.chainId === approval.chainId);
  const authorized = hosted
    ? getHostedWalletBindings(env, approval.payer).some(
        binding =>
          binding.entityId === hosted.entityId &&
          binding.chainId === approval.chainId &&
          binding.depositoryAddress.toLowerCase() === approval.spender,
      )
    : env.runtimeId?.toLowerCase() === approval.payer &&
      chain?.contracts?.depository?.toLowerCase() === approval.spender;
  if (!authorized) throw new Error('EVM_WALLET_APPROVAL_OWNER_OR_STACK_MISMATCH');
  const previous = readEvmWalletApproval(env, approval.chainId);
  if (previous && (previous.hosted || hosted || approval.nonce <= previous.nonce)) {
    if (
      previous.rawTransaction === approval.rawTransaction &&
      previous.hosted?.runId === hosted?.runId &&
      previous.hosted?.entityId === hosted?.entityId &&
      previous.hosted?.expiresAt === hosted?.expiresAt
    )
      return;
    throw new Error('EVM_WALLET_APPROVAL_NONCE_ALREADY_RECORDED');
  }
  env.infrastructure ??= {};
  const approvals = new Map(env.infrastructure.evmWalletApprovals);
  approvals.set(
    String(approval.chainId),
    hosted ? { rawTransaction: approval.rawTransaction, hosted } : approval.rawTransaction,
  );
  env.infrastructure.evmWalletApprovals = approvals;
};
