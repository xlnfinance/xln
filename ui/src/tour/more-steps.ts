import { letOwe } from '../components/account/manage-parts';
import { walletMoney } from '../runtime/money-asset';
import { getTokenMeta } from '../runtime/token-meta';
import type { WalletView } from '../runtime/views';
import { openAccount } from './basic';
import { draftOperations, empty, fromHome, hubAccount, hubName, money, needGas, pick, signOnBatch, sum, wayTo, type Guidance, type TourContext, type TourStep } from './step';
import { inRow } from './target';

const openHubs = (wallet: WalletView): bigint => BigInt(wallet.accounts.filter(account => account.isHub && account.dispute === 'none' && account.frameHeight > 0).length);
const newHub = (ctx: TourContext) => ctx.wallet.summaries.find(row => row.isHub && row.jurisdiction?.name === ctx.wallet.jurisdiction &&
  !ctx.wallet.accounts.some(account => account.counterpartyId === row.entityId));
const limits = (wallet: WalletView): bigint => sum(wallet.accounts.flatMap(account => account.tokens.map(token => token.delta.leftCreditLimit + token.delta.rightCreditLimit)));
const moneyReserve = (ctx: TourContext): bigint => {
  const token = walletMoney(ctx.wallet);
  return ctx.wallet.reserves.find(row => row.tokenId === token?.tokenId)?.amount ?? 0n;
};

function secondHub(ctx: TourContext): Guidance {
  const hub = newHub(ctx);
  const choose = hub && ctx.dom.has('open-account-submit') ? pick(ctx, 'open-account-choice', hub.entityId, hub.label) : null;
  return choose ? { ...choose, waiting: 'Waiting for the hub to sign the Account' } : openAccount(ctx);
}

function credit(ctx: TourContext): Guidance {
  const waiting = `Waiting for ${hubName(ctx)} to sign the new limit`;
  if (ctx.dom.has('credit-limit-waiting')) return { target: 'credit-limit-waiting', text: 'It is sent. The hub signs it in a moment.', waiting, look: true };
  if (ctx.dom.has('credit-over-cap')) return { target: 'credit-over-cap', text: 'This is above your own limit for the whole Account. Type a smaller number.', waiting, look: true };
  if (ctx.dom.has('extend-credit-amount')) return empty(ctx, 'extend-credit-amount')
    ? { target: 'extend-credit-amount', text: 'Enter 500. That is the most the hub may owe you in this token. If the limit was higher, you lower it now.', waiting }
    : { target: 'extend-credit-submit', text: 'Check the new limit and what you can lose. Then press this button yourself.', waiting };
  if (ctx.pathname.startsWith('/accounts/')) return { target: 'account-extend-credit', text: `Here you say how much ${hubName(ctx)} may owe you. Press “${letOwe(hubName(ctx))}”.`, waiting };
  const way = wayTo(ctx, '/');
  if (way) return { ...way, waiting };
  const row = inRow('account-row', hubAccount(ctx.wallet)?.counterpartyId ?? '');
  return ctx.dom.has(`${row} > account-open`)
    ? { target: `${row} > account-open`, text: `Open your Account with ${hubName(ctx)}.`, waiting }
    : { target: row, text: `Open the row of your Account with ${hubName(ctx)}.`, waiting };
}

/** The Move form from the Reserve. The person sees the three places of money while they choose. */
function fromReserve(ctx: TourContext, to: 'account' | 'external', amount: number): Guidance {
  const waiting = 'Waiting for the operation in your J-batch';
  const say = (target: string, text: string): Guidance => ({ target, text, waiting });
  if (ctx.dom.has('withdraw-confirm')) return say('withdraw-confirm', 'Check where the money goes and how much. Then confirm it yourself.');
  const token = walletMoney(ctx.wallet);
  if (moneyReserve(ctx) === 0n) {
    const way = wayTo(ctx, '/assets');
    return way ? { ...way, text: `Your Reserve is empty. ${way.text} There you get test money for it.`, waiting }
      : say('faucet-reserve', 'Ask yourself for test money in your Reserve with this button. The network confirms it in a moment.');
  }
  if (ctx.pathname !== '/move') return { ...fromHome(ctx, 'Open Move. It shows the three places of your money.', 'home-move'), waiting };
  const choose = token && pick(ctx, 'move-token', token.tokenId, getTokenMeta(token.tokenId).symbol);
  if (choose) return { ...choose, waiting };
  if (!ctx.dom.pressed('move-from-reserve')) return say('move-from-reserve', 'Choose Reserve as the start.');
  if (!ctx.dom.pressed(`move-to-${to}`)) return say(`move-to-${to}`, to === 'account' ? 'Choose the Account as the end.' : 'Choose External on-chain as the end.');
  if (to === 'account') {
    const hub = hubAccount(ctx.wallet);
    const account = hub && pick(ctx, 'move-target-hub', hub.counterpartyId, hub.label);
    if (account) return { ...account, waiting };
  } else if (empty(ctx, 'move-external-recipient')) return say('move-external-recipient', 'Paste the address that gets the money. To try it out, take your own address from Assets.');
  if (empty(ctx, 'move-amount')) return say('move-amount', `Enter ${money(ctx, amount)}.`);
  return ctx.dom.ready('move-draft') ? say('move-draft', 'Check the amount and press Add to J-batch yourself. Nothing is sent yet.')
    : { target: 'move-amount', text: 'The wallet says below what is still missing.', waiting, look: true };
}

const waits = (ctx: TourContext, kind: 'reserveToCollateral' | 'reserveToExternalToken'): boolean =>
  (ctx.wallet.frame?.activeEntity?.core.jBatchState?.batch[kind].length ?? 0) > 0;

function file(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the wallet to check your file';
  if (ctx.dom.has('backup-check-file')) return { target: 'backup-check-file', text: 'The file is in your downloads. Choose it here: the wallet opens it and checks that it is right.', waiting };
  const way = wayTo(ctx, '/');
  if (way) return { ...way, waiting };
  return ctx.dom.has('home-backup-save') ? { target: 'home-backup-save', text: 'Save the file yourself with this button.', waiting }
    : { target: 'home-backup-state', text: 'Your newest state is already with your watchtower. The button for a file appears here when it is not.' };
}

/** Each of these is short and can be skipped alone. */
export const MORE_STEPS: TourStep[] = [
  {
    id: 'second-hub', chapter: 'More to learn', title: 'Use a second hub', guide: secondHub,
    more: () => 'With two hubs you do not depend on one. Each Account has its own balance and its own collateral, and a payment can take either of them.',
    measure: openHubs,
    done: ctx => openHubs(ctx.wallet) > ctx.before,
    result: () => 'You have an Account with a second hub.',
    hurdle: ctx => newHub(ctx) ? '' : 'Your wallet knows no other hub on this network now. Press Skip.',
  },
  {
    id: 'credit', chapter: 'More to learn', title: 'Set a credit limit', guide: credit,
    more: ctx => `The limit is the most that you can lose if ${hubName(ctx)} fails. Payments to you stop at it. Collateral is not counted, because it is safe.`,
    measure: limits,
    done: ctx => limits(ctx.wallet) !== ctx.before,
    result: () => 'The new limit is signed.',
    hurdle: ctx => hubAccount(ctx.wallet) ? '' : 'You need an open Account with a hub for this. Press Skip.',
  },
  {
    id: 'move', chapter: 'More to learn', title: 'Move your own money', guide: ctx => fromReserve(ctx, 'account', 5),
    more: () => 'Your money can stand in three places: at your own address on the network, in the Reserve of the contract, and in Accounts. In an Account it pays at once. What you move there yourself is locked for you.',
    done: ctx => waits(ctx, 'reserveToCollateral'),
    result: () => 'The move waits in the J-batch.',
    hurdle: ctx => hubAccount(ctx.wallet) ? '' : 'You need an open Account with a hub for this. Press Skip.',
  },
  {
    id: 'withdraw', chapter: 'More to learn', title: 'Withdraw to an address', guide: ctx => fromReserve(ctx, 'external', 5),
    more: () => 'After this the money is outside of xln, at an address on the network. The contract pays it out, and no hub has to agree.',
    done: ctx => waits(ctx, 'reserveToExternalToken'),
    result: () => 'The withdrawal waits in the J-batch.',
  },
  {
    id: 'sign-moves', chapter: 'More to learn', title: 'Sign your moves',
    guide: ctx => { const gas = needGas(ctx); const waiting = 'Waiting for the Jurisdiction to confirm'; return gas ? { ...gas, waiting } : signOnBatch(ctx, waiting); },
    more: () => 'All operations that wait there go to the network together, for one signature and one fee.',
    measure: draftOperations,
    done: ctx => ctx.before > 0n && draftOperations(ctx.wallet) === 0n,
    result: () => 'The network has moved your money.',
    hurdle: ctx => ctx.before > 0n || draftOperations(ctx.wallet) > 0n ? '' : 'Nothing waits for your signature. Go back, or press Skip.',
  },
  {
    id: 'file', chapter: 'More to learn', title: 'Keep a backup file', guide: file,
    more: () => 'The file holds all your Accounts, locked with your key. It is as good as a watchtower, but it does not renew itself. Save a new one after payments.',
    done: ctx => Boolean(ctx.vault?.hasFile),
    result: () => 'Your backup file is checked.',
    hurdle: ctx => ctx.vault?.kind === 'remote' ? 'This wallet runs on another machine, so there is nothing to save here. Press Skip.' : '',
  },
];
