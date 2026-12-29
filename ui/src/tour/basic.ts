import { MONEY_WORDS } from '../components/money-words';
import { t } from '../i18n';
import { accountSafety, formatDuration, walletCanCloseSafely } from '../runtime/financial/sovereignty';
import { formatUsd } from '../runtime/format';
import type { AccountView, WalletView } from '../runtime/views';
import { empty, fromHome, happened, hubAccount, hubName, inToken, money, needGas, pick, signOnBatch, sum, wayTo, type Guidance, type TourContext, type TourStep } from './step';
import { RESTORE_STEPS } from './restore-steps';
import { inRow } from './target';

const collateralOf = (wallet: WalletView): bigint =>
  sum(wallet.accounts.flatMap(account => account.tokens.map(token => token.delta.collateral)));
const disputed = (wallet: WalletView): AccountView | undefined =>
  wallet.accounts.find(account => account.dispute !== 'none' && account.dispute !== 'closed');
const closedAccounts = (wallet: WalletView): bigint => BigInt(wallet.accounts.filter(account => account.dispute === 'closed').length);

/** Another hub shows that a payment travels; where only one is online, the payment goes to that one. */
const payee = (ctx: TourContext): string => {
  const own = hubAccount(ctx.wallet);
  const other = ctx.wallet.summaries.find(row => row.isHub && row.entityId !== own?.counterpartyId && row.jurisdiction?.name === ctx.wallet.jurisdiction);
  return (other && ctx.wallet.names.get(other.entityId)) || hubName(ctx);
};

/** `hub` is the one that this step needs. It is asked for only while no request is on its way. */
export function openAccount(ctx: TourContext, hub?: { entityId: string; label: string }): Guidance {
  const waiting = 'Waiting for the hub to sign the Account';
  if (ctx.openingHub) return { target: '', text: 'Your Account with the hub is being opened. This takes a few seconds.', waiting };
  // A row without a signed frame is a request on its way. Asking the person to open the Account again would only confuse them.
  if (ctx.wallet.accounts.some(account => account.isHub && account.dispute === 'none' && account.frameHeight === 0))
    return { target: '', text: 'The hub still has to sign your Account. This usually takes a few seconds. If it does not answer, open an Account with another hub.', waiting };
  if (ctx.dom.has('open-account-submit')) {
    const choose = hub && pick(ctx, 'open-account-choice', hub.entityId, hub.label);
    if (choose) return { ...choose, waiting };
    return ctx.dom.ready('open-account-submit')
      ? { target: 'open-account-submit', text: 'Check the hub, then press Open account yourself. The hub answers in a few seconds.', waiting }
      : empty(ctx, 'open-account-choice')
        ? { target: 'open-account-choice', text: 'Choose a hub from the list. Any of them will do.', waiting }
        : { target: 'open-account-submit', text: 'The wallet checks the hub and sends the request. If the button stays off, the form says why.', waiting, look: true };
  }
  return { ...fromHome(ctx, 'You need an Account with a hub. A hub is like a bank that passes your payments on. Open the form with this button.', 'home-open-account', 'test-money-choose-hub', 'home-test-funds'), waiting };
}

function testMoney(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the test money';
  const why = `${hubName(ctx)} sends you test money. It has no real value, so try everything.`;
  if (ctx.pathname === '/assets') return { target: 'faucet-offchain', text: `Ask for it yourself with this button. ${why}`, waiting };
  return { ...fromHome(ctx, `Ask for it yourself with this button. ${why}`, 'home-faucet', 'home-test-funds'), waiting };
}

export function readAccount(ctx: TourContext): Guidance {
  const way = wayTo(ctx, '/');
  if (way) return { ...way, waiting: 'Waiting for you to open the Account' };
  const account = hubAccount(ctx.wallet);
  const row = inRow('account-row', account?.counterpartyId ?? '');
  if (!ctx.dom.expanded(row)) return { target: row, text: `This is your Account with ${hubName(ctx)}. Open it to see what it is made of.`, waiting: 'Waiting for you to open the Account' };
  const hasCollateral = account ? account.tokens.some(token => token.derived.outCollateral > 0n) : false;
  return hasCollateral
    ? { target: row, text: `The violet part is ${MONEY_WORDS.unsecured}: ${hubName(ctx)} owes it to you. The green part is ${MONEY_WORDS.collateralized}: it is locked for you in the contract.` }
    : { target: row, text: `All of it is violet, ${MONEY_WORDS.unsecured}: ${hubName(ctx)} owes it to you. Later you will ask ${hubName(ctx)} to lock money for you, and that part becomes green.` };
}

function pay(ctx: TourContext): Guidance {
  const waiting = 'Waiting for your payment to arrive';
  const to = payee(ctx);
  if (ctx.pathname !== '/pay') return { ...fromHome(ctx, 'Open Pay. The light shows its button.', 'home-pay', 'desk-pay'), waiting };
  if (ctx.dom.has('pay-recipient-options')) return { target: ctx.dom.has(`pay-suggestion-${to}`) ? `pay-suggestion-${to}` : 'pay-recipient-options', text: `Choose ${to} as the receiver.`, waiting };
  if (empty(ctx, 'pay-to')) return { target: 'pay-to', text: `Type ${to} into this field. Then choose it from the list.`, waiting };
  if (empty(ctx, 'pay-amount')) return { target: 'pay-amount', text: `Enter ${money(ctx, 5)}.`, waiting };
  if (!ctx.dom.ready('pay-submit')) return { target: 'pay-amount', text: 'The wallet looks for a way to pay. If it finds none, change the amount or the receiver.', waiting, look: true };
  return { target: 'pay-submit', text: 'Check the receiver, the amount and the fee. Then press Pay yourself.', waiting };
}

function receipt(ctx: TourContext): Guidance {
  const waiting = 'Waiting for you to open the receipt';
  if (ctx.dom.has('payment-receipt') || (ctx.pathname === '/activity' && ctx.dom.has('activity-receipt')))
    return { target: ctx.dom.has('payment-receipt') ? 'payment-receipt' : 'activity-receipt', text: 'This is the receipt: who got the money, how much, and the fee. You find it here at any time.' };
  const way = wayTo(ctx, '/activity');
  return way ? { ...way, text: `${way.text} It lists every payment and swap.`, waiting } : { target: 'activity-row', text: 'Open your payment from the list.', waiting };
}

function receive(ctx: TourContext): Guidance {
  const waiting = 'Waiting for a payment to you';
  if (ctx.dom.has('receipt-done')) return { target: 'receipt-done', text: 'Press Done to close the receipt.', waiting };
  if (ctx.pathname !== '/receive') return { ...fromHome(ctx, 'Open Receive. The light shows its button.', 'home-receive'), waiting };
  if (empty(ctx, 'receive-amount')) return { target: 'receive-amount', text: `Enter ${money(ctx, 5)}. That is what you ask for.`, waiting };
  return { target: 'receive-copy-link', text: 'Copy the link and send it to somebody who has xln, or open it yourself in a private window with a second test wallet. Nobody at hand? Press Skip.', waiting };
}

/** Orders that waited before the lesson are not a part of it. */
const openOrders = (wallet: WalletView): bigint => BigInt(wallet.accounts.reduce((count, account) => count + account.doc.state.swapOffers.size, 0));

function swap(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the swap';
  if (ctx.dom.has('receipt-done')) return { target: 'receipt-done', text: 'Press Done to close the receipt.', waiting };
  if (ctx.pathname !== '/swap') return { ...fromHome(ctx, 'Open Swap. The light shows its button.', 'home-swap'), waiting };
  if (openOrders(ctx.wallet) > ctx.before && ctx.dom.has('swap-offer-row')) return { target: 'swap-offer-row', text: 'Your order waits in the order book. If nobody takes it, you can cancel it here yourself and enter a new one.', waiting, look: true };
  if (empty(ctx, 'swap-give')) return { target: 'swap-give', text: `Enter ${inToken(ctx, 'swap-give-token', '20')}. That is what you give.`, waiting };
  if (!ctx.dom.ready('swap-submit')) return { target: 'swap-disabled-reason', text: 'The wallet says here what is still missing.', waiting, look: true };
  return { target: 'swap-submit', text: 'Check what you give, what you get and the fee. Then press Swap yourself.', waiting };
}

const crossSettled = (wallet: WalletView): bigint =>
  BigInt([...(wallet.frame?.activeEntity?.core.crossJurisdictionSwaps?.values() ?? [])].filter(order => order.status === 'settled').length);

/** Free to skip: it needs an Account on two networks. */
export function cross(ctx: TourContext): Guidance {
  const waiting = 'Waiting for both networks to settle';
  if (ctx.pathname !== '/swap') return { ...fromHome(ctx, 'You can swap between two networks too. Open Swap, or go on with Skip.', 'home-swap'), waiting };
  if (ctx.dom.has('cross-order-clear')) return ctx.dom.ready('cross-order-clear')
    ? { target: 'cross-order-clear', text: 'Your order is in the book. When it is filled, press Clear yourself to take what you got.', waiting }
    : { target: 'cross-order-row', text: 'Both networks settle now. Keep the wallet open.', waiting, look: true };
  if (!ctx.dom.pressed('swap-cross-mode')) return { target: 'swap-cross-mode', text: `Choose ${t('swap.acrossJurisdictions')}.`, waiting };
  if (ctx.dom.ready('swap-submit')) return { target: 'swap-submit', text: 'Check what you get on the other network. Then press Swap yourself.', waiting };
  if (empty(ctx, 'swap-give')) return { target: 'swap-give', text: `Enter ${inToken(ctx, 'swap-give-token', '20')}. That is what you give.`, waiting };
  if (empty(ctx, 'swap-want') && ctx.dom.has('swap-use-cross-quote')) return { target: 'swap-use-cross-quote', text: 'The order needs a price. This button of the wallet enters the best one of the book. You can also type your own amount above.', waiting };
  return { target: 'swap-disabled-reason', text: 'The wallet says here what is still missing.', waiting, look: true };
}

function secure(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the Jurisdiction to confirm the collateral';
  const account = hubAccount(ctx.wallet);
  if (account && sum(account.doc.state.requestedRebalance.values()) > 0n)
    return { target: '', text: `${account.label} is locking the money. The network confirms it in a moment.`, waiting };
  if (ctx.dom.has('collateral-confirm')) return { target: 'collateral-confirm', text: 'This is the fee for the collateral. If you agree, confirm it yourself.', waiting };
  if (ctx.dom.has('collateral-amount')) return empty(ctx, 'collateral-amount')
    ? { target: ctx.dom.has('collateral-cover-promise') ? 'collateral-cover-promise' : 'collateral-amount', text: 'Choose how much the hub must lock for you. Best is all of it.', waiting }
    : { target: 'collateral-request', text: 'Open See the fee. Nothing is agreed yet.', waiting };
  if (ctx.dom.has('manage-tab-collateral')) return { target: 'manage-tab-collateral', text: 'Open Collateral.', waiting };
  if (ctx.pathname.startsWith('/accounts/')) return { target: ctx.dom.has('account-cover') ? 'account-cover' : 'account-manage', text: `Open this. There you can ask ${hubName(ctx)} to lock its own money for you.`, waiting };
  const way = wayTo(ctx, '/');
  if (way) return { ...way, waiting };
  const row = inRow('account-row', account?.counterpartyId ?? '');
  return ctx.dom.has(`${row} > account-open`)
    ? { target: `${row} > account-open`, text: `Open your Account with ${hubName(ctx)}.`, waiting }
    : { target: row, text: `Open the row of your Account with ${hubName(ctx)}.`, waiting };
}

const times = (ctx: TourContext): { answer: string; all: string } => {
  const account = disputed(ctx.wallet) ?? hubAccount(ctx.wallet);
  if (!account) return { answer: 'some time', all: 'some time' };
  const answer = formatDuration(accountSafety(account).answerSeconds);
  return { answer, all: answer };
};

function aboutDispute(ctx: TourContext): Guidance {
  const way = wayTo(ctx, '/sovereignty');
  if (way) return { ...way, text: `What if a hub stops answering? You take your money without it. That is a dispute. ${way.text}`, waiting: 'Waiting for you to open Security' };
  return { target: inRow('dispute-account', hubAccount(ctx.wallet)?.counterpartyId ?? ''), text: 'Here is your Account and what a dispute would bring you. You need nobody’s permission to start one.' };
}

function startDispute(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the dispute in your J-batch';
  if (ctx.dom.has('dispute-prepare-confirm')) return { target: 'dispute-prepare-confirm', text: 'This freezes the Account, and you can still stop here. If you want it, confirm it yourself.', waiting };
  if (ctx.dom.has('dispute-prepare')) return { target: 'dispute-prepare', text: 'Check what you get and when. Then go on with this button.', waiting };
  const gas = needGas(ctx);
  if (gas) return { ...gas, waiting };
  const way = wayTo(ctx, '/sovereignty');
  if (way) return { ...way, waiting };
  const row = inRow('dispute-account', (disputed(ctx.wallet) ?? hubAccount(ctx.wallet))?.counterpartyId ?? '');
  if (ctx.dom.has(`${row} > dispute-hurdle`)) return { target: `${row} > dispute-hurdle`, text: 'The wallet cannot start a dispute yet. It says here why.', waiting, look: true };
  return { target: `${row} > dispute-open`, text: `This closes your Account with ${hubName(ctx)} for good and takes about ${times(ctx).all}. If you want that, press Start a dispute yourself. To keep the Account, use Skip.`, waiting };
}

function signDispute(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the Jurisdiction to confirm the dispute';
  if (disputed(ctx.wallet)?.dispute === 'sent') return { target: '', text: 'It is sent. The network confirms it in a moment.', waiting };
  return signOnBatch(ctx, waiting);
}

export function endDispute(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the dispute to end';
  const nowMs = Date.now();
  const anyExpired = ctx.wallet.accounts.some(acc => {
    if (acc.dispute === 'none' || acc.dispute === 'closed') return false;
    const timeout = Number(acc.doc.activeDispute?.disputeTimeout || 0);
    return Number.isFinite(timeout) && timeout > 0 && nowMs >= timeout * 1000;
  });
  if (ctx.dom.has('batch-broadcast') && ctx.dom.ready('batch-broadcast')) {
    return {
      target: 'batch-broadcast',
      text: anyExpired
        ? 'The end of the dispute is ready, and a dispute timeout is over. Check it, sign yourself here, and keep this wallet open until every dispute ends.'
        : 'The end of the dispute is ready. Check it and sign yourself here.',
      waiting,
    };
  }
  if (ctx.dom.has('dispute-finalize') && ctx.dom.ready('dispute-finalize')) {
    return {
      target: 'dispute-finalize',
      text: anyExpired
        ? 'The time is over. End the dispute yourself with this button, and keep this wallet open until every dispute ends.'
        : 'The time is over. End the dispute yourself with this button.',
      waiting,
    };
  }
  const account = disputed(ctx.wallet);
  const safeToClose = walletCanCloseSafely(ctx.wallet, nowMs);
  const wait = anyExpired
    ? 'The time to answer is over. Open Security to check whether you can end the dispute now, and keep this wallet open and online until it ends.'
    : safeToClose
      ? `The hub has ${times(ctx).answer} to answer. You can close the wallet now and come back after that to end the dispute and collect your money.`
      : `The hub has ${times(ctx).answer} to answer. Keep this wallet open and online until it ends.`;
  const way = wayTo(ctx, '/sovereignty');
  return way ? { ...way, text: `${wait} ${way.text}`, waiting } : { target: inRow('dispute-account', account?.counterpartyId ?? ''), text: wait, waiting, look: true };
}

function simulate(ctx: TourContext): Guidance {
  const waiting = 'Waiting for you to open the simulation';
  const account = hubAccount(ctx.wallet) ?? ctx.wallet.accounts[0];
  if (ctx.dom.has('dispute-simulation')) return { target: 'dispute-simulation', text: 'Watch where the money goes. This is only a picture: nothing is sent and your Account stays open.' };
  const way = wayTo(ctx, '/');
  if (way) return { ...way, waiting };
  const row = inRow('account-row', account?.counterpartyId ?? '');
  return ctx.dom.expanded(row)
    ? { target: `${row} > simulate-dispute`, text: 'Open Simulate dispute. It is only a picture and sends nothing.', waiting }
    : { target: row, text: `Open the row of your Account with ${hubName(ctx)}.`, waiting };
}

export const BASIC_STEPS: [TourStep, ...TourStep[]] = [
  {
    id: 'account', chapter: 'Test money', title: 'Open an Account', guide: openAccount,
    more: () => 'You and the hub both sign every change of the balance. Nobody can change it alone, and nothing is written to the network until one of you needs it.',
    done: ctx => Boolean(hubAccount(ctx.wallet)),
    result: ctx => `You have an Account with ${hubName(ctx)}.`,
  },
  {
    id: 'money', chapter: 'Test money', title: 'Get test money', guide: testMoney,
    more: ctx => `The money comes through your Account. ${hubName(ctx)} now owes it to you. It is ${MONEY_WORDS.unsecured} until collateral stands behind it.`,
    done: ctx => ctx.wallet.usd.sendCapacity > 0,
    result: ctx => `You have ${formatUsd(ctx.wallet.usd.net)} of test money.`,
  },
  {
    id: 'read', chapter: 'Test money', title: 'See who holds it', guide: readAccount,
    more: ctx => `If ${hubName(ctx)} fails, you can lose what is ${MONEY_WORDS.unsecured}. What is ${MONEY_WORDS.collateralized} is yours in any case. Later you turn one into the other.`,
  },
  {
    id: 'pay', chapter: 'Payments', title: 'Pay', guide: pay,
    more: ctx => `${hubName(ctx)} owes you less, and it owes the receiver more. Both changes happen together or not at all. The network is not needed, so it takes about a second.`,
    done: ctx => happened(ctx, 'HtlcFinalized', 'fromEntity'),
    result: () => 'Paid. The receiver has the money.',
  },
  {
    id: 'receipt', chapter: 'Payments', title: 'Find the receipt', guide: receipt,
    more: () => 'The receipt comes from records that both sides signed, so it proves the payment.',
  },
  {
    id: 'receive', chapter: 'Payments', title: 'Get paid', guide: receive,
    more: ctx => `The link names you, the token and the amount. It holds no key. When somebody pays, ${hubName(ctx)} owes you ${money(ctx, 5)} more.`,
    done: ctx => happened(ctx, 'HtlcReceived', 'toEntity'),
    result: () => 'The payment arrived.',
  },
  {
    id: 'swap', chapter: 'Swap', title: 'Swap', guide: swap,
    more: ctx => `Your offer goes to the order book of ${hubName(ctx)}. Both amounts change in one signed step, or neither does, so nobody can take one side and run.`,
    measure: openOrders,
    done: ctx => happened(ctx, 'SwapFilled', 'entityId'),
    result: () => 'Swapped. You hold a second token now.',
  },
  {
    id: 'cross', chapter: 'Swap', title: 'Swap across Jurisdictions', guide: cross,
    more: () => 'You give a token on one network and get a token on the other. Both locks close together or not at all. No watchtower can finish it for you, so keep the wallet open until it ends.',
    measure: crossSettled,
    done: ctx => crossSettled(ctx.wallet) > ctx.before,
    result: () => 'Swapped across two networks.',
    hurdle: ctx => new Set(ctx.wallet.summaries.map(row => row.jurisdiction?.name).filter(Boolean)).size > 1 ? ''
      : 'Your wallet knows one network now. This lesson needs two. Press Skip.',
  },
  {
    id: 'secure', chapter: 'Dispute', title: 'Lock your money', guide: secure,
    more: ctx => `${hubName(ctx)} puts its own money into the contract for you. ${MONEY_WORDS.unsecured} turns into ${MONEY_WORDS.collateralized}. From then on it is yours even if the hub disappears.`,
    done: ctx => collateralOf(ctx.wallet) > 0n,
    result: () => 'Collateral stands behind your balance.',
    hurdle: ctx => hubAccount(ctx.wallet) ? '' : 'You need an open Account with a hub for this. Go back to the first step.',
  },
  {
    id: 'dispute', chapter: 'Dispute', title: 'What a dispute is', guide: aboutDispute,
    more: ctx => `The contract gets the last balance that you both signed. The other side has ${times(ctx).answer} to show a newer one. Then the contract pays: first the collateral, then from the reserve of the hub. What is still missing stays its debt to you.`,
  },
  {
    id: 'simulate', chapter: 'Dispute', title: 'Try it without risk', guide: simulate,
    more: ctx => `What is ${MONEY_WORDS.collateralized} goes to your Reserve. What is ${MONEY_WORDS.unsecured} comes from the Reserve of ${hubName(ctx)}. If that is not enough, the rest stays its debt to you.`,
    hurdle: ctx => ctx.wallet.accounts.length > 0 ? '' : 'You have no Account yet. Go back to the first step.',
  },
  {
    id: 'start', chapter: 'Dispute', title: 'Start a dispute', guide: startDispute, group: 'dispute',
    more: () => 'The Account freezes and your open orders in it are withdrawn. The dispute then waits in the J-batch. Nothing is sent until you sign there.',
    done: ctx => ['queued', 'sent', 'active'].includes(disputed(ctx.wallet)?.dispute ?? ''),
    result: () => 'The dispute is in your J-batch.',
    hurdle: ctx => hubAccount(ctx.wallet) || disputed(ctx.wallet) ? '' : 'You have no open Account with a hub, so there is nothing to dispute.',
  },
  {
    id: 'sign', chapter: 'Dispute', title: 'Sign it', guide: signDispute, group: 'dispute',
    more: () => 'The J-batch is the only place where you sign for the Jurisdiction. Several operations go together and you pay one fee.',
    done: ctx => disputed(ctx.wallet)?.dispute === 'active' || (!disputed(ctx.wallet) && closedAccounts(ctx.wallet) > 0n),
    result: () => 'The network has your dispute.',
  },
  {
    id: 'wait', chapter: 'Dispute', title: 'Wait for the end', guide: endDispute, group: 'dispute',
    more: () => 'If the hub shows an older balance, your wallet or your watchtower answers with the newer one. The wallet ends the dispute by itself while it is open and has money for the Jurisdiction fee.',
    done: ctx => !disputed(ctx.wallet) && closedAccounts(ctx.wallet) > 0n,
    result: () => 'The dispute is over and the contract has paid.',
  },
  {
    id: 'reserve', chapter: 'Dispute', title: 'See where the money is', group: 'dispute',
    guide: ctx => {
      const way = wayTo(ctx, '/');
      return way ? { ...way, waiting: 'Waiting for you to open Home' }
        : { target: 'holdings-reserve', text: `Your money is in your Reserve now: ${formatUsd(ctx.wallet.usd.reserve)}. No hub holds it.` };
    },
    more: () => 'The Reserve is your own balance in the contract. Use Move to put it into an Account with another hub and pay with it, or to send it to an outside address. The old Account stays closed.',
  },
  ...RESTORE_STEPS,
];
