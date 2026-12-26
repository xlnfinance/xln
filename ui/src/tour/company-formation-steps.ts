import { isNumbered } from '../runtime/financial/ownership';
import { wayTo, type TourContext, type TourStep } from './step';

const isCompany = (ctx: TourContext): boolean => isNumbered(ctx.wallet.entityId);

/** Highlight-only Delaware-style company formation walkthrough. Never acts on behalf of the owner. */
export const COMPANY_FORMATION_STEPS: readonly [TourStep, ...TourStep[]] = [
  {
    id: 'cf-gas',
    chapter: 'Setup',
    title: 'Check network gas',
    guide(ctx) {
      if (ctx.gas !== 0n) return { target: '', text: 'Your signer already has gas for registering an Entity on the network.' };
      return wayTo(ctx, '/assets') ?? { target: 'faucet-gas', text: 'Request testnet gas yourself on Assets so you can register your Entity on the network.' };
    },
    more: () => 'Registering a numbered Entity executes one transaction on the selected Jurisdiction.',
    done: ctx => ctx.gas !== null && ctx.gas > 0n,
  },
  {
    id: 'cf-identity',
    chapter: 'Charter',
    title: 'Identity & Jurisdiction',
    guide(ctx) {
      return wayTo(ctx, '/ownership') ?? (ctx.dom.has('formation-name')
        ? { target: 'formation-name', text: 'Name the Entity and review the Jurisdiction. Legal incorporation documents stay offline; only the board hash goes on chain.' }
        : { target: 'formation-open-form', text: 'Open the company formation panel to begin your charter.' });
    },
    more: () => 'A numbered Entity separates corporate governance from your personal signer key. Expand the Delaware checklist to keep legal filings aligned.',
  },
  {
    id: 'cf-captable',
    chapter: 'Charter',
    title: 'CONTROL & DIVIDEND cap table',
    guide(ctx) {
      return wayTo(ctx, '/ownership') ?? {
        target: ctx.dom.has('entity-charter') ? 'entity-charter' : 'share-supply',
        text: 'Each Entity starts with 100 billion CONTROL (governance) and 100 billion DIVIDEND (economic) shares in its own non-voting treasury. One billion equals 1%.',
      };
    },
    more: () => 'Authority ladder from strongest to weakest: CONTROL (C) > BOARD (B) > DIVIDEND (D) > FOUNDATION (F). Treasury and own-Reserve shares cannot vote.',
  },
  {
    id: 'cf-board',
    chapter: 'Governance',
    title: 'Board seats & quorum donut',
    guide(ctx) {
      return wayTo(ctx, '/ownership') ?? {
        target: ctx.dom.has('formation-board-donut') ? 'formation-board-donut' : 'formation-quorum',
        text: 'Assign board seats, voting weights, and the quorum threshold. The donut shows who can authorize corporate actions together.',
      };
    },
    more: () => 'Multi-seat boards collect signed seat consents before registering. Watch for the sole-control warning if one signer meets the full threshold.',
  },
  {
    id: 'cf-delays',
    chapter: 'Governance',
    title: 'Delays & opt-in 60-day recovery',
    guide(ctx) {
      return wayTo(ctx, '/ownership') ?? {
        target: ctx.dom.has('authority-order') ? 'authority-order' : 'entity-charter',
        text: 'CONTROL proposals wait 1 day and DIVIDEND proposals wait 3 days. Foundation override defaults to 0s (disabled); opt into 60 days only if you want offline recovery.',
      };
    },
    more: () => 'On chain, foundationDelay is sealed at birth: 0s disables Foundation override forever (cannot be turned on later), and an opt-in delay (>= 60 days) can only be extended or permanently locked to 0s.',
  },
  {
    id: 'cf-review',
    chapter: 'Register',
    title: 'Review & register Entity',
    guide(ctx) {
      return wayTo(ctx, '/ownership') ?? {
        target: 'formation-submit',
        text: 'Verify the name, seats, quorum, and charter terms, then submit the registration yourself.',
      };
    },
    more: () => 'XLN registers the board hash and mints fixed 100B CONTROL and 100B DIVIDEND supplies into the Entity treasury.',
    done: isCompany,
  },
  {
    id: 'cf-open',
    chapter: 'Launch',
    title: 'Open governance & release shares',
    guide(ctx) {
      return wayTo(ctx, '/ownership') ?? {
        target: ctx.dom.has('formation-open') ? 'formation-open' : ctx.dom.has('corporate-passport') ? 'corporate-passport' : 'release-shares',
        text: 'Open your registered Entity to view its live passport and release shares to Reserve yourself when ready to distribute governance votes.',
      };
    },
    more: () => 'Once at least 1 CONTROL share circulates outside the treasury and own Reserve, the board can no longer unilaterally move treasury CONTROL shares.',
  },
];
