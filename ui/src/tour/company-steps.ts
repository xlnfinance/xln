import { ENTITY_SHARE_SUPPLY, isNumbered, openAccountsOf } from '../runtime/financial/ownership';
import { walletMoney } from '../runtime/money-asset';
import { useApp } from '../runtime/store';
import { getTokenMeta } from '../runtime/token-meta';
import { openAccount } from './basic';
import { draftOperations, empty, enter, fromHome, hubAccount, inToken, money, needGas, pick, signOnBatch, wayTo, type Guidance, type TourContext, type TourStep } from './step';

/** The Entities that this wallet can sign for. A summary without a signer is a profile of somebody else. */
const own = (ctx: TourContext) => ctx.wallet.summaries.filter(row => row.signerId && !row.isHub);
const isCompany = (ctx: TourContext): boolean => isNumbered(ctx.wallet.entityId);
/** The company of these lessons: the open one, else the newest. */
const company = (ctx: TourContext) => isCompany(ctx) ? own(ctx).find(row => row.entityId === ctx.wallet.entityId)
  : own(ctx).filter(row => isNumbered(row.entityId)).sort((left, right) => left.entityId < right.entityId ? 1 : -1)[0];
const person = (ctx: TourContext) => {
  const home = company(ctx)?.jurisdiction?.name;
  return own(ctx).find(row => !isNumbered(row.entityId) && row.jurisdiction?.name === home);
};
const shareSymbol = (ctx: TourContext, kind: 'CONTROL' | 'DIVIDEND'): string => `${kind}-${BigInt(company(ctx)?.entityId ?? 0)}`;
const shareToken = (ctx: TourContext, kind: 'CONTROL' | 'DIVIDEND'): number => {
  const symbol = shareSymbol(ctx, kind);
  return useApp.getState().tokenCatalog.find(token => token.symbol === symbol)?.tokenId ?? 0;
};
const reserveOf = (ctx: TourContext, tokenId: number): bigint => ctx.wallet.reserves.find(row => row.tokenId === tokenId)?.amount ?? 0n;
const inAccounts = (ctx: TourContext, tokenId: number): bigint => ctx.wallet.accounts.flatMap(account => account.tokens)
  .filter(token => token.tokenId === tokenId).reduce((total, token) => total + token.signed, 0n);

const switchTo = (ctx: TourContext, row: { entityId: string; label: string } | undefined, waiting: string): Guidance | null => {
  if (!row || row.entityId === ctx.wallet.entityId) return null;
  const option = `entity-switcher-entity@${row.entityId}`;
  return ctx.dom.has(option) ? { target: option, text: `Choose ${row.label}.`, waiting }
    : { target: 'entity-switcher-trigger', text: `The name at the top says whose money you see. Open it and choose ${row.label}.`, waiting };
};
/** Where a decision needs several votes, every act of the company is first a request to the board. */
const atBoard = (ctx: TourContext): Guidance | null => {
  const core = isCompany(ctx) ? ctx.wallet.frame?.activeEntity?.core : undefined;
  const mine = [...core?.proposals.values() ?? []].some(({ proposer, refused }) => refused === undefined && proposer.toLowerCase() === ctx.wallet.signerId.toLowerCase());
  return mine ? { target: '', text: 'You asked, and your vote is in. Now the second signer opens Companies in their own wallet, reads the request and presses Approve.', waiting: 'Waiting for the vote of the second signer' } : null;
};
const asCompany = (ctx: TourContext, waiting: string): Guidance | null => switchTo(ctx, company(ctx), waiting) ?? atBoard(ctx);
const NO_COMPANY = 'You have no company yet. Do the lesson Create a company first, or press Skip.';
const needsCompany = (ctx: TourContext): string => company(ctx) ? '' : NO_COMPANY;
const needsShares = (ctx: TourContext): string => needsCompany(ctx) || (shareToken(ctx, 'CONTROL') ? '' : 'Your company has no shares yet. Do the lesson Issue shares first, or press Skip.');

function create(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the Jurisdiction to register the company';
  if (ctx.dom.has('formation-open')) return { target: 'formation-open', text: 'Your company is registered. Open it yourself with this button.', waiting };
  if (ctx.dom.has('formation-under-way')) return { target: 'formation-under-way', text: 'The network registers your company. This takes a few seconds.', waiting, look: true };
  const gas = needGas(ctx);
  if (gas) return { ...gas, waiting };
  const way = wayTo(ctx, '/ownership');
  if (way) return { ...way, waiting };
  if (!ctx.dom.has('formation-name')) return { target: 'formation-open-form', text: 'Open Create an organization.', waiting };
  if (!ctx.dom.ready('formation-name')) return { target: '', text: 'The network registers your company. This takes a few seconds.', waiting };
  if (empty(ctx, 'formation-name')) return { target: 'formation-name', text: 'Type Aurora. Any other name is fine too.', waiting };
  if (ctx.dom.has('formation-signature')) return empty(ctx, 'formation-signature')
    ? { target: 'formation-signature', text: 'Send the board request above to the second person. In Companies they open Join an organization, paste it and confirm. Then paste their signature here.', waiting }
    : { target: 'formation-verify', text: 'Let the wallet check the signature with this button.', waiting };
  if (!ctx.dom.has('formation-cosigner') && ctx.dom.has('formation-add-signer')) return { target: 'formation-add-signer', text: 'Add a second signer with this button: another person, or you in another browser. Alone? Then register with the button at the end of the form.', waiting };
  if (ctx.dom.ready('formation-submit')) return { target: 'formation-submit', text: 'Check the name and the signers. Then register the company yourself with this button.', waiting };
  if (empty(ctx, 'formation-cosigner')) return { target: 'formation-cosigner', text: 'Paste the signer address of the second person. They see it in their own wallet: Companies, Create an organization, beside You. Nobody there? Remove the line with × and register alone.', waiting };
  if (ctx.dom.value('formation-quorum').trim() !== '2') return { target: 'formation-quorum', text: 'Type 2. Then the company acts only when both of you agree.', waiting };
  if (ctx.dom.has('formation-request')) return { target: 'formation-request', text: 'Nobody becomes a signer without agreeing. Make the request for the second person with this button.', waiting };
  return { target: 'formation-cosigner', text: 'This is not a signer address yet. Check it with the second person.', waiting };
}

/** The board has signed its first state. Before that the company cannot do anything. */
const started = (ctx: TourContext): boolean => Number(ctx.wallet.frame?.activeEntity?.core.height ?? 0) > 0;

function board(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the device of the second signer';
  const elsewhere = asCompany(ctx, waiting);
  if (elsewhere) return elsewhere;
  const way = wayTo(ctx, '/ownership');
  if (way) return { ...way, waiting };
  if (started(ctx)) return { target: 'board', text: 'This is your board: who can sign, and how many votes a decision needs. If it needs two, the other signer approves each act of the company in their own wallet.' };
  if (ctx.dom.has('board-device-invite')) return { target: 'board-device-invite', text: 'Give this invitation to the second person. In Companies they open Join an organization, paste it and connect. Keep both wallets open.', waiting, look: true };
  if (ctx.dom.has('board-device-connect')) return { target: 'board-device-connect', text: 'The second signer needs the full state of the company on their own device. Make the invitation with this button.', waiting };
  return { target: '', text: 'The company learns its board from the network. This takes a few seconds.', waiting };
}

function issue(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the Jurisdiction to issue the shares';
  const elsewhere = asCompany(ctx, waiting) ?? (() => { const gas = needGas(ctx); return gas && { ...gas, waiting }; })();
  if (elsewhere) return elsewhere;
  const way = wayTo(ctx, '/ownership');
  if (way) return { ...way, waiting };
  return ctx.dom.ready('release-shares')
    ? { target: 'release-shares', text: 'Issue the shares yourself with this button. Your company gets 100 billion control shares and 100 billion dividend shares.', waiting }
    : { target: 'release-shares', text: 'The wallet says here what it waits for.', waiting, look: true };
}

/** The hub where the person can buy: both sides must meet in one order book. */
const sharedHub = (ctx: TourContext): string | undefined => {
  const buyer = person(ctx);
  return buyer && openAccountsOf(buyer.entityId).find(id => ctx.wallet.hubs.has(id));
};
function companyAccount(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the hub to sign the Account';
  const elsewhere = asCompany(ctx, waiting);
  if (elsewhere) return elsewhere;
  const hub = sharedHub(ctx);
  const choose = hub && ctx.dom.has('open-account-submit') ? pick(ctx, 'open-account-choice', hub, ctx.wallet.names.get(hub) ?? 'the hub of your own wallet') : null;
  return choose ? { ...choose, waiting } : openAccount(ctx);
}

/** Move, up to the operation in the J-batch. Every part of the form is one press. */
function move(ctx: TourContext, plan: { symbol: string; tokenId: number; to: 'reserve' | 'account'; amount: number; why: string; recipient?: { entityId: string; label: string } | undefined }): Guidance {
  const waiting = 'Waiting for the operation in your J-batch';
  const say = (part: Pick<Guidance, 'target' | 'text'>): Guidance => ({ ...part, waiting });
  if (ctx.dom.has('withdraw-confirm')) return say({ target: 'withdraw-confirm', text: 'Check who gets what. Then confirm it yourself.' });
  if (ctx.pathname !== '/move') return say(fromHome(ctx, `Open Move. ${plan.why}`, 'home-move'));
  const token = pick(ctx, 'move-token', plan.tokenId, plan.symbol);
  if (token) return say(token);
  if (!ctx.dom.pressed('move-from-reserve')) return say({ target: 'move-from-reserve', text: 'They are in the Reserve. Choose it as the start.' });
  if (!ctx.dom.pressed(`move-to-${plan.to}`)) return say({ target: `move-to-${plan.to}`, text: plan.to === 'account' ? 'They go into the Account with the hub. Choose it.' : 'They go to a Reserve again. Choose it.' });
  if (plan.recipient) {
    if (!ctx.dom.has('move-recipient-directory')) return say({ target: 'move-recipient-summary', text: 'Open this, because they go to somebody else.' });
    const recipient = pick(ctx, 'move-recipient-directory', plan.recipient.entityId, plan.recipient.label);
    if (recipient) return say(recipient);
  }
  if (plan.to === 'account') {
    const hub = hubAccount(ctx.wallet);
    const account = hub && pick(ctx, 'move-target-hub', hub.counterpartyId, hub.label);
    if (account) return say(account);
  }
  const amount = enter(ctx, 'move-amount', plan.amount, plan.symbol, plan.why);
  if (amount) return say(amount);
  if (ctx.dom.has('move-add-token')) return ctx.dom.ready('move-add-token')
    ? say({ target: 'move-add-token', text: 'The Account does not know this token yet. Add it yourself with this button. It costs nothing.' })
    : say({ target: '', text: 'The hub adds the token to the Account.' });
  return ctx.dom.ready('move-draft')
    ? say({ target: 'move-draft', text: 'Check the amount and press Add to J-batch yourself. Nothing is sent yet.' })
    : { target: 'move-amount', text: 'The wallet says below what is still missing.', waiting, look: true };
}

const give = (ctx: TourContext): Guidance => asCompany(ctx, 'Waiting for you to open the company') ?? move(ctx, {
  symbol: shareSymbol(ctx, 'CONTROL'), tokenId: shareToken(ctx, 'CONTROL'), to: 'reserve', amount: 1000, recipient: person(ctx),
  why: 'The shares go from the company to you.',
});
const lock = (ctx: TourContext): Guidance => asCompany(ctx, 'Waiting for you to open the company') ?? move(ctx, {
  symbol: shareSymbol(ctx, 'DIVIDEND'), tokenId: shareToken(ctx, 'DIVIDEND'), to: 'account', amount: 500000,
  why: 'The shares go into the Account of the company, to be sold there.',
});

function offer(ctx: TourContext): Guidance {
  const waiting = 'Waiting for your offer in the order book';
  const elsewhere = asCompany(ctx, waiting);
  if (elsewhere) return elsewhere;
  if (ctx.pathname !== '/swap') return { ...fromHome(ctx, 'Open Swap. There the company can offer its shares.', 'home-swap'), waiting };
  const paid = walletMoney(ctx.wallet);
  const choose = pick(ctx, 'swap-give-token', shareToken(ctx, 'DIVIDEND'), shareSymbol(ctx, 'DIVIDEND'))
    ?? (paid && pick(ctx, 'swap-want-token', paid.tokenId, getTokenMeta(paid.tokenId).symbol));
  if (choose) return { ...choose, waiting };
  const amount = enter(ctx, 'swap-give', 500000, shareSymbol(ctx, 'DIVIDEND'), 'That is how many shares you sell.');
  if (amount) return { ...amount, waiting };
  if (empty(ctx, 'swap-limit-price')) return { target: 'swap-limit-price', text: `Enter ${inToken(ctx, 'swap-want-token', '0.0001')} as the price of one share. All of them bring ${money(ctx, 50)}.`, waiting };
  return ctx.dom.ready('swap-submit')
    ? { target: 'swap-submit', text: 'Check the offer and press Swap yourself. It waits in the book until somebody takes it.', waiting }
    : { target: 'swap-disabled-reason', text: 'The wallet says here what is still missing.', waiting, look: true };
}

function buy(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the shares';
  const elsewhere = switchTo(ctx, person(ctx), waiting);
  if (elsewhere) return { ...elsewhere, text: `Now you are the buyer. ${elsewhere.text}` };
  if (ctx.pathname !== '/swap') return { ...fromHome(ctx, 'Open Swap. There you can buy shares of your company.', 'home-swap'), waiting };
  const paid = walletMoney(ctx.wallet);
  const choose = (paid && pick(ctx, 'swap-give-token', paid.tokenId, getTokenMeta(paid.tokenId).symbol))
    ?? pick(ctx, 'swap-want-token', shareToken(ctx, 'DIVIDEND'), shareSymbol(ctx, 'DIVIDEND'));
  if (choose) return { ...choose, waiting };
  const amount = enter(ctx, 'swap-give', 20, paid ? getTokenMeta(paid.tokenId).symbol : '', 'You get about 200000 shares for it.');
  if (amount) return { ...amount, waiting };
  return ctx.dom.ready('swap-submit')
    ? { target: 'swap-submit', text: 'Check how many you get and the fee. Then press Swap yourself.', waiting }
    : { target: 'swap-disabled-reason', text: 'The wallet says here what is still missing.', waiting, look: true };
}

function control(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the count of the votes';
  const elsewhere = switchTo(ctx, person(ctx), waiting);
  if (elsewhere) return elsewhere;
  const way = wayTo(ctx, '/ownership');
  if (way) return { ...way, waiting };
  if (ctx.dom.value('takeover-seat-role') === 'majority') return { target: 'takeover-seat-role', text: 'You hold more than half of the votes. So you can replace the board, whatever the present board says.' };
  const target = company(ctx);
  const choose = target && pick(ctx, 'takeover-target', target.entityId, target.label);
  if (choose) return { ...choose, waiting };
  return ctx.dom.ready('takeover-check')
    ? { target: 'takeover-check', text: 'Let the network count your votes with this button.', waiting }
    : { target: '', text: 'The network counts the votes.', waiting };
}

const effect = (ctx: TourContext): bigint => draftOperations(ctx.wallet);
const givenOut = (ctx: TourContext): boolean => {
  const kept = reserveOf(ctx, shareToken(ctx, 'CONTROL'));
  return isCompany(ctx) && kept > 0n && kept < ENTITY_SHARE_SUPPLY;
};
const inBatch = (ctx: TourContext, kind: 'reserveToReserve' | 'reserveToCollateral'): boolean =>
  isCompany(ctx) && (ctx.wallet.frame?.activeEntity?.core.jBatchState?.batch[kind].length ?? 0) > 0;

export const COMPANY_STEPS: TourStep[] = [
  {
    id: 'company', chapter: 'Company', title: 'Create a company', guide: create,
    more: () => 'The network gives the company a number and keeps the list of its signers and the votes that a decision needs. The company has its own Accounts, its own Reserve and its own J-batch, apart from your money. Fewer votes are possible too: with 1 of 2, either signer can act alone, also with all the money of the company.',
    done: isCompany,
    result: ctx => `${ctx.wallet.name} is registered, and you look at its wallet now.`,
  },
  {
    id: 'board', chapter: 'Company', title: 'Meet the board', guide: board, hurdle: needsCompany,
    more: () => 'Every signer keeps the full state on their own device. With 2 votes needed, nothing moves until both have signed. The board can be replaced later, and the network then waits for a notice time.',
  },
  {
    id: 'issue', chapter: 'Shares', title: 'Issue shares', guide: issue, hurdle: needsCompany,
    more: () => 'Control shares vote about who sits on the board. Dividend shares carry the economic rights. The network makes both once, and nobody can print more.',
    done: ctx => isCompany(ctx) && reserveOf(ctx, shareToken(ctx, 'CONTROL')) > 0n,
    result: () => 'The shares are in the Reserve of the company.',
  },
  {
    id: 'company-account', chapter: 'Shares', title: 'Give the company an Account', guide: companyAccount, hurdle: needsCompany,
    more: () => 'A company needs an Account with a hub just like a person. It opens one with the hub that you use, so that seller and buyer meet in the same order book.',
    done: ctx => isCompany(ctx) && Boolean(hubAccount(ctx.wallet)),
    result: () => 'The company has its own Account.',
  },
  {
    id: 'give', chapter: 'Shares', title: 'Take control shares', guide: give, hurdle: needsShares,
    more: () => 'Shares vote only from a Reserve. Those that the company itself keeps do not vote. So 1000 shares in your hands are all the votes there are.',
    done: ctx => inBatch(ctx, 'reserveToReserve') || givenOut(ctx),
    result: () => 'The transfer waits in the J-batch.',
  },
  {
    id: 'lock-shares', chapter: 'Shares', title: 'Bring shares to market', guide: lock, hurdle: needsShares,
    more: () => 'The contract locks these shares as collateral of the Account. The hub cannot lose them, and they can be sold without the network.',
    done: ctx => inBatch(ctx, 'reserveToCollateral') || (isCompany(ctx) && inAccounts(ctx, shareToken(ctx, 'DIVIDEND')) > 0n),
    result: () => 'Both operations wait in one J-batch.',
  },
  {
    id: 'sign-shares', chapter: 'Shares', title: 'Sign both at once', hurdle: ctx => needsShares(ctx) || (isCompany(ctx) && ctx.before === 0n ? 'Nothing waits for your signature. Go back one step, or press Skip.' : ''),
    guide: ctx => asCompany(ctx, 'Waiting for you to open the company') ?? signOnBatch(ctx, 'Waiting for the Jurisdiction to confirm'),
    more: () => 'Two operations, one signature, one Jurisdiction fee. That is what the J-batch is for.',
    measure: draftOperations,
    done: ctx => isCompany(ctx) && ctx.before > 0n && effect(ctx) === 0n,
    result: () => 'The network has done both.',
  },
  {
    id: 'offer', chapter: 'Shares', title: 'Sell shares', guide: offer, hurdle: needsShares,
    more: () => 'The company now has a price. The offer stays in the book of the hub until it is taken or cancelled. Shares and money change hands in one signed step.',
    done: ctx => isCompany(ctx) && ctx.wallet.accounts.some(account => [...account.doc.state.swapOffers.values()].some(entry => entry.giveTokenId === shareToken(ctx, 'DIVIDEND'))),
    result: () => 'The offer is in the order book.',
  },
  {
    id: 'buy', chapter: 'Shares', title: 'Buy shares', guide: buy, hurdle: needsShares,
    more: () => 'You take the best offer of the book. The hub gives you the shares and gives the company your money, both or neither. Anybody with an Account at this hub could do the same.',
    done: ctx => !isCompany(ctx) && inAccounts(ctx, shareToken(ctx, 'DIVIDEND')) > 0n,
    result: () => 'You own a part of the company.',
  },
  {
    id: 'control', chapter: 'Shares', title: 'Who is in control', guide: control, hurdle: needsShares,
    more: () => 'With more than half of the control shares you can propose a new board here. The network waits for the notice time, so that everybody sees it coming, and then the new board takes over.',
  },
];
