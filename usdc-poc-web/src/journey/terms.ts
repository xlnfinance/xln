import { getAddress, Interface, keccak256 } from 'ethers';
import { generateLazyEntityId } from '../../../core/entity/factory';
import { encodeCanonicalConsensusBytes } from '../../../core/protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../core/protocol/crypto/keccak-text';
import { hosted, localBinding } from '../hosted';
import type { Binding, HostedSession, SigningRequest } from '../hosted';
import { signTyped } from '../metamask';
import type { Wallet, WalletTransaction } from '../metamask';
import type { AccountBinding } from './account';

type BoundStack = Omit<AccountBinding, 'boardWeight'>;
type AccountStatus = { status: 'open' | 'opening' | 'ready'; ackPending: boolean; routeReady?: boolean };
export type FeeEstimate = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
type GasTerms = FeeEstimate & { nonce: number; gasLimit: bigint };
type BatchCall = { to: string; entityNonce: bigint; batchHash: string };
const depository = new Interface(['function processBatch(bytes,bytes,uint256)']);
export type Targets = {
  source: AccountBinding;
  target: AccountBinding;
  targetCredit: bigint | null;
  accounts: { source: AccountStatus; target: AccountStatus };
};
export type HostedTargets = Omit<Targets, 'source' | 'target'> & {
  runId: string;
  source: BoundStack;
  target: BoundStack;
};
export type Terms = {
  runId: string;
  runtimeId: string;
  source: BoundStack;
  target: BoundStack;
  amount: bigint;
  recipient: string;
  expectedPayout: bigint;
  minimumPayout: bigint;
  hubFee: bigint;
  expiresAt: number;
  targetGross: bigint;
  priceTicks: bigint;
  policyVersion: number;
  sourceGas: GasTerms & { approvalGasLimit: bigint };
  targetGas: GasTerms;
  coverGas: GasTerms;
  calls: {
    approval: { to: string; data: string };
    e2r: BatchCall;
    r2c: BatchCall;
    withdrawal?: Omit<BatchCall, 'batchHash'>;
  };
};
export type Offer = SigningRequest & {
  terms: Terms;
  feeEstimates: Partial<Record<'source' | 'target' | 'cover', FeeEstimate>>;
  stage: 'approval' | 'e2r' | 'r2c' | 'cross-j' | 'cover' | 'withdrawal';
  status: 'awaitingAuthorization' | 'authorized';
};
export type R2CStatus = {
  runId: string;
  status:
    | 'awaitingR2C'
    | 'awaitingPublication'
    | 'awaitingCertification'
    | 'awaitingAccount'
    | 'certified'
    | 'spent'
    | 'reverted';
  depositCertified?: boolean;
  collateral: bigint;
  receipt: { hash: string; status: number; blockNumber: number } | null;
};

function assertStack(session: HostedSession, stack: BoundStack, binding: Binding, weight: bigint) {
  if (
    binding.boardWeight !== weight ||
    generateLazyEntityId([{ name: session.walletAddress, weight }], weight) !== binding.entityId ||
    stack.entityId !== binding.entityId ||
    stack.chainId !== binding.chainId ||
    getAddress(stack.depositoryAddress) !== getAddress(binding.depositoryAddress) ||
    getAddress(stack.entityProviderAddress) !== getAddress(binding.entityProviderAddress) ||
    !/^0x[0-9a-f]{64}$/.test(stack.hubEntityId) ||
    stack.hubEntityId === stack.entityId ||
    stack.tokenId !== 1
  )
    throw new Error('The run terms do not match the two hosted boards and stacks.');
}

export function bindTargets(session: HostedSession, result: HostedTargets): Targets {
  const source = localBinding(session);
  const target = session.entities.find(binding => binding.entityId !== source.entityId);
  if (!target || result.runId !== session.runId) throw new Error('The hosted target Account is unavailable.');
  assertStack(session, result.source, source, 1n);
  assertStack(session, result.target, target, 2n);
  return {
    ...result,
    source: { ...result.source, boardWeight: source.boardWeight },
    target: { ...result.target, boardWeight: target.boardWeight },
  };
}

function validateFeeEstimates(offer: Offer): Offer {
  const { feeEstimates } = offer;
  const invalid = new Error('The hosted gas estimate is invalid.');
  if (!feeEstimates || typeof feeEstimates !== 'object' || Array.isArray(feeEstimates)) throw invalid;
  for (const estimate of Object.values(feeEstimates)) {
    if (
      typeof estimate?.maxFeePerGas !== 'bigint' ||
      typeof estimate.maxPriorityFeePerGas !== 'bigint' ||
      estimate.maxFeePerGas <= 0n ||
      estimate.maxPriorityFeePerGas < 0n ||
      estimate.maxPriorityFeePerGas > estimate.maxFeePerGas
    )
      throw invalid;
  }
  return offer;
}

export function bindOffer(session: HostedSession, targets: Targets, offer: Offer): Offer {
  validateFeeEstimates(offer);
  const { terms } = offer;
  assertStack(session, terms.source, targets.source, 1n);
  assertStack(session, terms.target, targets.target, 2n);
  if (
    terms.runId !== session.runId ||
    terms.runtimeId !== session.runtimeId ||
    getAddress(terms.recipient).toLowerCase() !== session.walletAddress ||
    terms.amount !== 1_000_000n ||
    terms.minimumPayout < 850_000n ||
    terms.expectedPayout < terms.minimumPayout ||
    terms.expectedPayout + terms.hubFee !== terms.targetGross ||
    terms.targetGross !== targets.targetCredit ||
    terms.source.hubEntityId !== targets.source.hubEntityId ||
    terms.target.hubEntityId !== targets.target.hubEntityId ||
    getAddress(terms.source.tokenAddress) !== getAddress(targets.source.tokenAddress) ||
    getAddress(terms.target.tokenAddress) !== getAddress(targets.target.tokenAddress) ||
    terms.priceTicks <= 0n
  )
    throw new Error('The hosted quote does not match the 1 USDC run and payout limits.');
  return offer;
}

export async function readOffer(session: HostedSession, targets: Targets, signal?: AbortSignal): Promise<Offer> {
  return bindOffer(session, targets, await hosted<Offer>('journey/terms', {}, signal));
}

type SourceStep = 'approval' | 'e2r' | 'r2c';

export function verifyWireGas(offer: Offer, tx: WalletTransaction, limits: GasTerms, gasLimit = limits.gasLimit) {
  const invalid = new Error('The requested transaction exceeds the signed run limits.');
  if (
    offer.status !== 'authorized' ||
    Date.now() >= offer.terms.expiresAt ||
    Number(tx.nonce) !== limits.nonce ||
    !tx.gas ||
    BigInt(tx.gas) <= 0n ||
    BigInt(tx.gas) > gasLimit ||
    !tx.maxFeePerGas ||
    BigInt(tx.maxFeePerGas) <= 0n ||
    BigInt(tx.maxFeePerGas) > limits.maxFeePerGas ||
    !tx.maxPriorityFeePerGas ||
    BigInt(tx.maxPriorityFeePerGas) < 0n ||
    BigInt(tx.maxPriorityFeePerGas) > BigInt(tx.maxFeePerGas) ||
    BigInt(tx.maxPriorityFeePerGas) > limits.maxPriorityFeePerGas
  )
    throw invalid;
}

export function verifyJourneyWire(offer: Offer, step: SourceStep, tx: WalletTransaction) {
  const { terms } = offer;
  const limits = terms.sourceGas;
  const expected = terms.calls[step];
  const nonce = limits.nonce + (step === 'approval' ? 0 : step === 'e2r' ? 1 : 2);
  const gasLimit = step === 'approval' ? limits.approvalGasLimit : limits.gasLimit;
  const invalid = new Error('The requested transaction exceeds the signed run limits.');
  if (tx.to.toLowerCase() !== expected.to) throw invalid;
  verifyWireGas(offer, tx, { ...limits, nonce }, gasLimit);
  if ('data' in expected) {
    if (tx.data !== expected.data) throw invalid;
  } else {
    const [encoded, , entityNonce] = depository.decodeFunctionData('processBatch', tx.data);
    if (entityNonce !== expected.entityNonce || keccak256(encoded) !== expected.batchHash) throw invalid;
  }
}

export async function authorizeJourney(wallet: Wallet, targets: Targets, offer: Offer) {
  const { primaryType, message } = offer.typedData;
  const { terms } = offer;
  if (
    primaryType !== 'HostedJourney' ||
    message.runId !== terms.runId ||
    message.recipient?.toLowerCase() !== wallet.address ||
    message.sourceEntity !== terms.source.entityId ||
    message.targetEntity !== terms.target.entityId ||
    Number(message.targetChainId) !== terms.target.chainId ||
    message.amount !== terms.amount.toString() ||
    message.hubFee !== terms.hubFee.toString() ||
    message.expectedPayout !== terms.expectedPayout.toString() ||
    message.minimumPayout !== terms.minimumPayout.toString() ||
    Number(message.expiresAt) !== terms.expiresAt ||
    terms.expiresAt <= Date.now() ||
    message.termsHash !== keccakBytesHash(encodeCanonicalConsensusBytes(terms))
  )
    throw new Error('The authorization request must bind the displayed terms and both stacks.');
  const signature = await signTyped(wallet, targets.source, offer);
  return validateFeeEstimates(await hosted<Offer>('journey/authorize', { digest: offer.digest, signature }));
}
