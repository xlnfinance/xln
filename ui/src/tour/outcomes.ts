import type { WalletView } from '../runtime/views';
import { walletMoney } from '../runtime/money-asset';
import { wholeUsdToAnchoredAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import type { TourContext } from './steps';

export const core = (wallet: WalletView) => wallet.frame?.activeEntity?.core;
/** The lessons count in the dollar of the network. Where there is none, nothing of it moves and no money lesson completes. */
const dollar = (wallet: WalletView): number => walletMoney(wallet)?.tokenId ?? 0;
const dollars = (wallet: WalletView, whole: bigint): bigint => {
  const money = walletMoney(wallet);
  return money ? wholeUsdToAnchoredAmount(money, whole) : 0n;
};
export const reserve = (wallet: WalletView) => core(wallet)?.reserves.get(dollar(wallet)) ?? 0n;
export const collateral = (wallet: WalletView) =>
  wallet.accounts.reduce((sum, account) => sum + (account.tokens.find(token => token.tokenId === dollar(wallet))?.delta.collateral ?? 0n), 0n);
export const external = (wallet: WalletView) => wallet.onchain.find(row => row.tokenId === dollar(wallet))?.amount ?? 0n;

/** Only the signed Account subcontract tree proves funding; bank requests and portfolio previews do not. */
export const claims = (wallet: WalletView, kind: 'save' | 'loan') =>
  wallet.accounts.flatMap(account =>
    [...(account.doc.state.subcontracts ?? [])].flatMap(([id, claim]) =>
      'creditorIsLeft' in claim &&
      claim.tokenId === dollar(wallet) &&
      claim.principal > 0n &&
      (kind === 'save'
        ? claim.kind !== 'loan' && claim.creditorIsLeft === account.isLeft
        : claim.kind === 'loan' && claim.creditorIsLeft !== account.isLeft)
        ? [{ id: `${account.counterpartyId}:${id}`, principal: claim.principal }]
        : [],
    ),
  );

export const committed = (ctx: TourContext): ctx is TourContext & { before: WalletView } =>
  Boolean(
    ctx.before &&
    !ctx.wallet.loading &&
    ctx.wallet.entityId === ctx.before.entityId &&
    core(ctx.wallet)?.entityId === ctx.wallet.entityId &&
    ctx.wallet.frameHeight > ctx.before.frameHeight,
  );
export const newClaim = (ctx: TourContext, kind: 'save' | 'loan'): boolean =>
  committed(ctx) && claims(ctx.wallet, kind).some(claim => !claims(ctx.before, kind).some(old => old.id === claim.id));
export const closedClaim = (ctx: TourContext, kind: 'save' | 'loan'): boolean =>
  committed(ctx) &&
  claims(ctx.before, kind).length > 0 &&
  claims(ctx.before, kind).every(old => !claims(ctx.wallet, kind).some(claim => old.id === claim.id));
export const creditRaised = (ctx: TourContext): boolean =>
  committed(ctx) &&
  ctx.wallet.accounts.some(account => {
    const old = ctx.before.accounts.find(row => row.counterpartyId === account.counterpartyId);
    return (
      old &&
      account.frameHeight > old.frameHeight &&
      account.tokens.some(
        token => token.derived.peerCreditLimit > (old.tokens.find(row => row.tokenId === token.tokenId)?.derived.peerCreditLimit ?? 0n),
      )
    );
  });
export const moved = (ctx: TourContext): boolean =>
  committed(ctx) &&
  Boolean(walletMoney(ctx.wallet)) &&
  collateral(ctx.wallet) >= collateral(ctx.before) + dollars(ctx.wallet, 5n) &&
  reserve(ctx.wallet) <= reserve(ctx.before) - dollars(ctx.wallet, 5n);
export const withdrawn = (ctx: TourContext): boolean =>
  committed(ctx) && Boolean(walletMoney(ctx.wallet)) && reserve(ctx.wallet) <= reserve(ctx.before) - dollars(ctx.wallet, 5n) &&
  external(ctx.wallet) >= external(ctx.before) + dollars(ctx.wallet, 5n);
export const crossClosed = (ctx: TourContext): boolean =>
  committed(ctx) &&
  [...(core(ctx.wallet)?.crossJurisdictionSwaps ?? [])].some(
    ([id, order]) =>
      order.source.entityId === ctx.wallet.entityId &&
      !core(ctx.before)?.crossJurisdictionSwaps?.has(id) &&
      ['settled', 'cancelled'].includes(order.status),
  );
export const formed = (ctx: TourContext): boolean =>
  Boolean(
    ctx.before &&
    core(ctx.wallet)?.entityId === ctx.wallet.entityId &&
    core(ctx.wallet)?.height &&
    /^0x0{55}[0-9a-f]{9}$/i.test(ctx.wallet.entityId) &&
    !ctx.before.summaries.some(row => row.entityId === ctx.wallet.entityId),
  );

export const signedBalance = (wallet: WalletView, tokenId = dollar(wallet)) =>
  wallet.accounts.reduce((sum, account) => sum + (account.tokens.find(token => token.tokenId === tokenId)?.signed ?? 0n), 0n);

/** Terminal events come from durable Runtime receipts, after the Account debit/credit commits. Amount 0 is a request for any amount. */
export function invoicePaid(invoice: TourContext['invoice'], event: TourContext['incoming']): boolean {
  if (!invoice || !event) return false;
  return event.name === 'HtlcReceived' && event.runtimeId === invoice.runtimeId && event.height >= invoice.fromHeight &&
    event.data['entityId'] === invoice.entityId && event.data['toEntity'] === invoice.entityId &&
    event.data['tokenId'] === invoice.tokenId && (invoice.amount === 0n || event.data['amount'] === invoice.amount.toString()) &&
    (event.data['description'] ?? '') === invoice.description &&
    (!invoice.hashlock || event.data['hashlock'] === invoice.hashlock) && (!invoice.id || event.data['invoiceId'] === invoice.id);
}

export const received = (ctx: TourContext): boolean =>
  committed(ctx) && Boolean(ctx.incoming) && ctx.invoice?.entityId === ctx.wallet.entityId && ctx.invoice.runtimeId === ctx.runtimeId &&
  ctx.invoice.tokenId === dollar(ctx.wallet) && ctx.invoice.amount === dollars(ctx.wallet, 5n) && invoicePaid(ctx.invoice, ctx.incoming) &&
  (ctx.incoming?.height ?? -1) > ctx.before.frameHeight && (ctx.incoming?.height ?? Infinity) <= ctx.wallet.frameHeight &&
  signedBalance(ctx.wallet) >= signedBalance(ctx.before) + dollars(ctx.wallet, 5n);

/**
 * Both chapters require this sender's same runtime/entity/hashlock/token/amount
 * to initiate after entry (and restore for Recovery), then finalize by the current
 * committed frame. An old Paid receipt or pre-restore initiation cannot prove it;
 * offsetting credit may legitimately leave the signed balance unchanged.
 */
export function committedPayment(ctx: TourContext, afterHeight = ctx.before?.frameHeight ?? Infinity): boolean {
  const event = ctx.outgoing;
  const baseline = Math.max(afterHeight, ctx.before?.frameHeight ?? Infinity);
  return Boolean(committed(ctx) &&
    event?.runtimeId === ctx.runtimeId && event.name === 'HtlcFinalized' &&
    event.height > baseline && event.height <= ctx.wallet.frameHeight &&
    event.data['entityId'] === ctx.wallet.entityId && event.data['fromEntity'] === ctx.wallet.entityId &&
    event.data['tokenId'] === 1 && /^\d+$/.test(String(event.data['amount'])) && BigInt(String(event.data['amount'])) >= 1_000_000n &&
    typeof event.data['hashlock'] === 'string' && /^0x[0-9a-f]{64}$/i.test(event.data['hashlock']) &&
    ctx.initiations?.some(initiated => initiated.name === 'HtlcInitiated' &&
      initiated.height > baseline && initiated.height <= event.height &&
      initiated.runtimeId === event.runtimeId && initiated.data['entityId'] === event.data['entityId'] &&
      initiated.data['fromEntity'] === event.data['fromEntity'] && initiated.data['hashlock'] === event.data['hashlock'] &&
      initiated.data['tokenId'] === event.data['tokenId'] && initiated.data['amount'] === event.data['amount']));
}

export const recovered = (ctx: TourContext): boolean =>
  Boolean(ctx.restored?.runtimeId === ctx.runtimeId && ctx.restored.entityIds.includes(ctx.wallet.entityId) &&
    committedPayment(ctx, ctx.restored.height));

export type TourBaseline = { step: string; wallet: WalletView };

/** Company formation compares against its original personal identity; other exercises follow the selected entity. */
export function tourBaseline(start: TourBaseline | null, step: string, wallet: WalletView): TourBaseline | null {
  if (!wallet.frame || wallet.loading || core(wallet)?.entityId !== wallet.entityId) return start;
  const changedEntity = start?.wallet.entityId !== wallet.entityId && step !== 'company';
  const funded = start && ['move', 'withdraw'].includes(step) && reserve(wallet) > reserve(start.wallet);
  return start?.step !== step || changedEntity || funded ? { step, wallet } : start;
}
