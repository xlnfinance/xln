import type { AccountReplica } from '@xln/core/types/account';
import { VALUELESS_CHAIN_IDS } from '@xln/core/jurisdiction/adapter/chain-ids';
import type { WalletView } from '../views';
import { getEmbeddedEnv, requireAdapter } from '../adapter';
import { peekXLN } from '../xln-loader';
import { requestFaucet } from '../financial/external';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import { waitFor } from '../tx';
import { parseAmount } from '../format';
import { useApp } from '../store';
import { CreditLimitFullError } from './credit-limit';
import { collateralFee, counterpartyFeePolicy } from './manage';
import { passedLimit } from './receive-capacity';
import { getTokenMeta, knownTokenIds } from '../token-meta';
import { walletMoney } from '../money-asset';
import type { TokenId } from '@xln/core/protocol/units';

/** Only a network whose money is worthless may offer test money; elsewhere the words would describe real funds. */
export const offersTestMoney = (chainId: number | undefined): boolean => VALUELESS_CHAIN_IDS.has(Number(chainId));

// A local account at height zero has not yet received the hub's first acknowledgement.
export const faucetHub = <T extends Pick<WalletView['accounts'][number], 'isHub' | 'disputed' | 'frameHeight'>>(accounts: readonly T[]) =>
  accounts.find(account => account.isHub && !account.disputed && account.frameHeight > 0);

// The compact wallet view carries the queue count, while the live replica carries the queue.
export const needsFaucetCredit = (
  doc: { pendingFrame?: unknown; mempoolCount: number },
  inbound: bigint,
  amount: bigint,
): boolean => !doc.pendingFrame && doc.mempoolCount === 0 && inbound < amount;

const hasPendingFrame = (doc: AccountReplica): boolean => Boolean(doc.pendingFrame) || doc.mempool.length > 0;

export type FaucetAccountSnapshot = {
  currentHeight: number;
  balance: bigint;
  outPeerCredit: bigint;
  requestedRebalance: bigint;
  outCollateral: bigint;
  jNonce: number;
};

/**
 * Clicks crossing the auto-rebalance soft limit deduct a bounded rebalance fee
 * right as the faucet transfer settles on a new committed Account frame.
 */
export const isFaucetDeliveryConfirmed = (
  before: FaucetAccountSnapshot,
  after: FaucetAccountSnapshot,
  amount: bigint,
  rebalanceFeeBound: bigint,
): boolean => {
  if (after.currentHeight <= before.currentHeight) return false;
  if (after.balance >= before.balance + amount) return true;
  const feeBound = rebalanceFeeBound > 0n && rebalanceFeeBound < amount ? rebalanceFeeBound : 0n;
  const rebalanceMoved =
    after.requestedRebalance > before.requestedRebalance
    || after.outCollateral > before.outCollateral
    || after.jNonce > before.jNonce;
  return rebalanceMoved && after.balance >= before.balance + amount - feeBound;
};

const snapshotFaucetAccount = (
  xln: NonNullable<ReturnType<typeof peekXLN>>,
  doc: AccountReplica,
  entityId: string,
  tokenId: TokenId,
): FaucetAccountSnapshot => {
  const delta = doc.state.deltas.get(tokenId);
  const isLeft = entityId.toLowerCase() === doc.state.leftEntity.toLowerCase();
  const derived = delta ? xln.deriveDelta(delta, isLeft) : null;
  return {
    currentHeight: Number(doc.currentHeight ?? 0),
    balance: derived ? accountNetBalance(derived) : 0n,
    outPeerCredit: derived ? derived.outPeerCredit : 0n,
    requestedRebalance: doc.state.requestedRebalance.get(tokenId) ?? 0n,
    outCollateral: derived ? derived.outCollateral : 0n,
    jNonce: Number(doc.state.jNonce ?? 0),
  };
};

export const expectedRebalanceFeeBound = (
  doc: AccountReplica,
  entityId: string,
  projectedOutPeerCredit: bigint,
  tokenId: TokenId,
): bigint => {
  const isLeft = entityId.toLowerCase() === doc.state.leftEntity.toLowerCase();
  const policy = counterpartyFeePolicy(doc, isLeft, tokenId);
  return policy ? collateralFee(policy, projectedOutPeerCredit) : 0n;
};

export async function receiveTestMoney(wallet: WalletView, onStage: (stage: string) => void, creditSubmitted = false): Promise<string> {
  if (!offersTestMoney(wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId))
    throw new Error('Test funds are unavailable on this network.');
  const hub = faucetHub(wallet.accounts);
  if (!hub) throw new Error('Connect a hub before receiving test money.');
  const money = walletMoney(wallet);
  if (!money) throw new Error('This network names no dollar asset, so it has no test money.');
  const { tokenId } = money;
  if (!knownTokenIds().includes(tokenId)) throw new Error('The test faucet asset is not registered on this network.');
  const token = getTokenMeta(tokenId);
  const amount = parseAmount('100', token.decimals);
  // The hub does not know this limit: it would sign, and the own wallet would refuse its frame.
  const ownLimit = passedLimit(hub.creditorPolicy, hub.tokens.find(row => row.tokenId === tokenId), tokenId, amount, {
    referenceTokens: wallet.frame?.activeEntity?.core?.config.jurisdiction?.usdReferenceTokens,
    catalog: useApp.getState().tokenCatalog,
  });
  if (ownLimit) {
    throw new CreditLimitFullError(hub.counterpartyId, `${hub.label} would owe you more than your limit of ${ownLimit}. Raise the limit to get more.`);
  }
  const xln = peekXLN();
  if (!xln) throw new Error('Wallet runtime is not ready');
  const entityId = wallet.entityId;
  const input = {
    ownerEntityId: entityId,
    counterpartyEntityId: hub.counterpartyId,
    tokenId,
    requiredInboundAmount: amount,
    collateralPercent: 0,
    creditBufferBps: 0 as const,
    allowOpenAccount: false,
  };
  const accountPath = `entity/${encodeURIComponent(entityId.toLowerCase())}/account/${encodeURIComponent(hub.counterpartyId.toLowerCase())}`;
  const adapter = requireAdapter();
  const readReplica = async (): Promise<AccountReplica> => {
    if (requireAdapter() !== adapter || !adapter.commandReady)
      throw new Error('Wallet connection stopped. Reopen the wallet before continuing.');
    const doc = await adapter.read<AccountReplica>(accountPath);
    if (!doc) throw new Error('Hub account is not ready');
    if (!doc.currentHeight) throw new Error('Waiting for the hub to confirm this account.');
    if (doc.status !== 'active' || doc.activeDispute) {
      throw new Error(`ACCOUNT_FROZEN:${hub.counterpartyId}`);
    }
    return doc;
  };
  onStage('Checking account…');
  let doc = await readReplica();
  // The faucet is a plain payment: it never changes a credit limit. If the
  // initial hub-open credit frame is still committing, wait for it before
  // reporting an insufficient limit; never raise the limit automatically.
  let plan = xln.planReceiveCapacity({ ...input, account: doc.state });
  if (plan.status !== 'ready' && (creditSubmitted || hasPendingFrame(doc))) {
    // The command can be accepted before a pending frame becomes visible to a remote wallet.
    onStage('Waiting for hub confirmation…');
    await waitFor(async () => {
      doc = await readReplica();
      plan = xln.planReceiveCapacity({ ...input, account: doc.state });
      return plan.status === 'ready' || (!creditSubmitted && !hasPendingFrame(doc));
    }, 'hub credit confirmation', 15_000, 250);
  }
  if (plan.status !== 'ready') {
    throw new CreditLimitFullError(hub.counterpartyId, `${hub.label} needs more capacity to receive 100 ${token.symbol}.`);
  }
  const before = snapshotFaucetAccount(xln, doc, entityId, tokenId);
  const rebalanceFeeBound = expectedRebalanceFeeBound(doc, entityId, before.outPeerCredit + amount, tokenId);
  const env = getEmbeddedEnv();
  if (env && !xln.getP2P(env)?.isConnected()) throw new Error('The wallet is offline and is trying to connect again. Try again when it is back online.');
  if (requireAdapter() !== adapter || !adapter.commandReady) throw new Error('Wallet connection changed.');
  onStage('Requesting funds…');
  await requestFaucet('offchain', {
    jurisdiction: wallet.jurisdiction,
    entityId,
    signerId: wallet.signerId,
    runtimeId: adapter.runtimeId,
    hubEntityId: hub.counterpartyId,
    tokenId,
    tokenSymbol: token.symbol,
    amount: '100',
  });
  onStage('Confirming payment…');
  await waitFor(
    async () => {
      const latestDoc = await readReplica();
      const afterFeeBound = expectedRebalanceFeeBound(latestDoc, entityId, before.outPeerCredit + amount, tokenId);
      const effectiveFeeBound = afterFeeBound > rebalanceFeeBound ? afterFeeBound : rebalanceFeeBound;
      return isFaucetDeliveryConfirmed(before, snapshotFaucetAccount(xln, latestDoc, entityId, tokenId), amount, effectiveFeeBound);
    },
    'confirmed test payment',
    30_000,
    250,
  );
  return token.symbol;
}
