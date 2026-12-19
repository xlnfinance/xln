import { getBytes, keccak256, type Transaction } from 'ethers';
import { Depository__factory } from '../../../../../jurisdictions/typechain-types';
import { requireTargetBacking } from '../../../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/preflight';
import { buildExternalTokenToReserveBatch } from '../../../../jurisdiction/adapter/events/contract-codec';
import { createEmptyBatch, encodeJBatch } from '../../../../jurisdiction/machine/batch';
import { readEvmWalletApproval, walletApprovalAbi } from '../../../../runtime/j-submit/evm/wallet-approval';
import type { RuntimeReplica } from '../../../../runtime/types';
import { quoteApproval, readApprovalNonce } from '../approval/rpc';
import { HostedWalletRequestError } from '../session';
import { holdJourney, sourceAmount, type JourneyLeg } from './market';

export const steps = ['approval', 'e2r', 'r2c', 'cross-j'] as const;
type HostedSourceStep = (typeof steps)[number];
export type HostedJourneyStep = HostedSourceStep | 'cover' | 'withdrawal';
export type HostedWalletSpend = Exclude<HostedSourceStep, 'cross-j'>;

const depository = Depository__factory.createInterface();
const batchGasLimit = 2_000_000n;
const approvalData = (source: JourneyLeg) =>
  walletApprovalAbi.encodeFunctionData('approve', [source.depositoryAddress, sourceAmount]);

export const readJourneySource = async (env: RuntimeReplica, wallet: string, runId: string, source: JourneyLeg) => {
  const { chainId, entityId, provider, adapter, token, depositoryAddress } = source;
  const approval = readEvmWalletApproval(env, chainId);
  if (
    approval &&
    (approval.payer !== wallet ||
      approval.hosted?.runId !== runId ||
      approval.hosted.entityId !== entityId ||
      approval.spender !== depositoryAddress.toLowerCase() ||
      approval.token !== token.address.toLowerCase() ||
      approval.amount !== sourceAmount)
  )
    holdJourney('HOSTED_JOURNEY_APPROVAL_CONFLICT');
  const [nonce, pending, entityNonce, balance] = await Promise.all([
    readApprovalNonce(provider, wallet, 'latest'),
    readApprovalNonce(provider, wallet, 'pending'),
    adapter.getEntityNonce(entityId),
    adapter.readWalletSnapshot({ owner: wallet, tokenAddresses: [token.address], includeNativeBalance: true }),
  ]);
  const firstNonce = approval?.nonce ?? nonce;
  const spent = nonce - firstNonce;
  if (pending !== nonce || !steps[spent] || (spent > 0 && !approval))
    holdJourney('HOSTED_JOURNEY_SOURCE_NONCE_UNRESOLVED');
  if (spent < 2 && (balance.tokenBalances[0] ?? 0n) < sourceAmount)
    holdJourney('HOSTED_JOURNEY_SOURCE_USDC_INSUFFICIENT');
  if (balance.nativeBalance === null) return holdJourney('HOSTED_JOURNEY_SOURCE_GAS_UNAVAILABLE');
  return {
    firstNonce,
    nonce,
    firstEntityNonce: entityNonce + 1n - BigInt(Math.max(0, spent - 1)),
    spent,
    native: balance.nativeBalance,
  };
};

export const readJourneyGas = async (leg: JourneyLeg, payer: string) => {
  const [nonce, pending, native, fees] = await Promise.all([
    readApprovalNonce(leg.provider, payer, 'latest'),
    readApprovalNonce(leg.provider, payer, 'pending'),
    leg.provider.getBalance(payer),
    leg.provider.getFeeData(),
  ]);
  if (nonce !== pending) holdJourney('HOSTED_JOURNEY_GAS_PAYER_NONCE_UNRESOLVED');
  if (
    fees.maxFeePerGas === null ||
    fees.maxPriorityFeePerGas === null ||
    fees.maxFeePerGas <= 0n ||
    fees.maxPriorityFeePerGas < 0n ||
    fees.maxPriorityFeePerGas > fees.maxFeePerGas
  )
    return holdJourney('HOSTED_JOURNEY_FEES_UNAVAILABLE');
  return {
    gasLimit: batchGasLimit,
    nonce,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    native,
  };
};

export type JourneyGas = Omit<Awaited<ReturnType<typeof readJourneyGas>>, 'native'>;

export const readSourceGas = async (
  source: JourneyLeg,
  wallet: string,
  sourceState: Awaited<ReturnType<typeof readJourneySource>>,
) => {
  const gas = await readJourneyGas(source, wallet);
  if (gas.nonce !== sourceState.nonce) holdJourney('HOSTED_JOURNEY_SOURCE_NONCE_CHANGED');
  const approval =
    sourceState.spent === 0
      ? await quoteApproval(source.provider, wallet, source.token.address, approvalData(source))
      : null;
  if (approval && approval.nonce !== gas.nonce) holdJourney('HOSTED_JOURNEY_SOURCE_NONCE_CHANGED');
  const { native: _native, ...limits } = gas;
  return { ...limits, nonce: sourceState.firstNonce, approvalGasLimit: approval?.gas ?? 0n };
};

export const reserveTargetBacking = async (target: JourneyLeg, amount: bigint) => {
  try {
    return await requireTargetBacking(
      {
        depository: target.depositoryAddress,
        token: target.token.address,
        userEntity: target.entityId,
        hubEntity: target.hubEntityId,
      },
      { current: target.provider, historical: target.provider },
      amount,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('USDC_EXECUTION_TARGET_BACKING_INSUFFICIENT'))
      throw new HostedWalletRequestError(409, error.message);
    throw error;
  }
};

export const authorizedCalls = (source: JourneyLeg, firstEntityNonce: bigint) => {
  const r2cBatch = createEmptyBatch();
  r2cBatch.reserveToCollateral.push({
    tokenId: source.token.tokenId,
    receivingEntity: source.entityId,
    pairs: [{ entity: source.hubEntityId, amount: sourceAmount }],
  });
  const e2rBatch = buildExternalTokenToReserveBatch({
    entityId: source.entityId,
    tokenAddress: source.token.address,
    amount: sourceAmount,
    tokenType: 0,
    externalTokenId: source.token.externalTokenId,
    internalTokenId: source.token.tokenId,
  });
  return {
    approval: { to: source.token.address.toLowerCase(), data: approvalData(source) },
    e2r: {
      to: source.depositoryAddress.toLowerCase(),
      entityNonce: firstEntityNonce,
      batchHash: keccak256(encodeJBatch(source.entityId, e2rBatch)),
    },
    r2c: {
      to: source.depositoryAddress.toLowerCase(),
      entityNonce: firstEntityNonce + 1n,
      batchHash: keccak256(encodeJBatch(source.entityId, r2cBatch)),
    },
  };
};

export type SourceCalls = ReturnType<typeof authorizedCalls>;
export type JourneyCalls = SourceCalls & { withdrawal: { to: string; entityNonce: bigint } };

export const requireCall = (calls: SourceCalls, step: HostedWalletSpend, call: { to: string; data: string }) => {
  const expected = calls[step];
  if (expected.to !== call.to.toLowerCase()) holdJourney('HOSTED_JOURNEY_WIRE_CALL_CHANGED');
  if ('data' in expected) {
    if (expected.data !== call.data) holdJourney('HOSTED_JOURNEY_WIRE_CALL_CHANGED');
    return;
  }
  try {
    const parsed = depository.parseTransaction({ data: call.data });
    if (
      parsed?.name === 'processBatch' &&
      keccak256(getBytes(parsed.args[0])) === expected.batchHash &&
      parsed.args[2] === expected.entityNonce
    )
      return;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  }
  holdJourney('HOSTED_JOURNEY_WIRE_CALL_CHANGED');
};

export const requireJourneyWire = (wire: Transaction, wallet: string, chainId: number, gas: JourneyGas) => {
  if (
    wire.type !== 2 ||
    wire.from?.toLowerCase() !== wallet ||
    wire.value !== 0n ||
    wire.chainId !== BigInt(chainId) ||
    wire.nonce !== gas.nonce ||
    wire.gasLimit <= 0n ||
    wire.gasLimit > gas.gasLimit ||
    wire.maxFeePerGas === null ||
    wire.maxPriorityFeePerGas === null ||
    wire.maxFeePerGas <= 0n ||
    wire.maxFeePerGas > gas.maxFeePerGas ||
    wire.maxPriorityFeePerGas > gas.maxPriorityFeePerGas ||
    wire.accessList?.length
  )
    holdJourney('HOSTED_JOURNEY_WIRE_LIMITS_CHANGED');
};
