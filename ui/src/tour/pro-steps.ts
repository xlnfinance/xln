import { useApp } from '../runtime/store';
import { wayTo, type TourStep } from './step';

/** Highlight-only Pro-mode power-user walkthrough. Never acts on behalf of the owner. */
export const PRO_STEPS: readonly [TourStep, ...TourStep[]] = [
  {
    id: 'pro-enable',
    chapter: 'Mode',
    title: 'Switch to Pro mode',
    guide(ctx) {
      return wayTo(ctx, '/') ?? {
        target: ctx.dom.has('mode-pro') ? 'mode-pro' : 'pro-mode-toggle',
        text: 'Turn on Pro mode to reveal confirmed frame heights, proof details, cross-Jurisdiction swap tools, and Inspector shortcuts.',
      };
    },
    more: () => 'Pro mode adds observability and advanced controls without changing how your keys or money work.',
    done: () => useApp.getState().proMode,
  },
  {
    id: 'pro-rcpan',
    chapter: 'Credit & Risk',
    title: 'Read the shared value bar',
    guide(ctx) {
      return wayTo(ctx, '/') ?? {
        target: ctx.dom.has('unified-capacity-bar') ? 'unified-capacity-bar' : 'home-balance-open',
        text: 'One ruler compares Collateralized (locked on chain, safe if a Hub fails) against Unsecured (Hub IOU capped by your credit limit) and in-flight holds.',
      };
    },
    more: () => 'Expand the balance card to inspect exact per-token reserves, collateral, and confirmed proof summaries.',
  },
  {
    id: 'pro-credit-policy',
    chapter: 'Credit & Risk',
    title: 'Inspect Account credit policy',
    guide(ctx) {
      const hub = ctx.wallet.accounts.find(account => account.isHub);
      if (hub && ctx.pathname === `/accounts/${hub.counterpartyId}`) {
        return {
          target: ctx.dom.has('account-credit-usage') ? 'account-credit-usage' : 'account-extend-credit',
          text: 'Check bilateral credit limits, reduce-only risk flags, and the automatic collateral rebalance threshold for this Hub Account.',
        };
      }
      return wayTo(ctx, '/manage') ?? {
        target: hub ? `account-row@${hub.counterpartyId}` : 'nav-manage',
        text: 'Open a Hub Account to inspect its bilateral credit policy and collateral ruler lanes.',
      };
    },
    more: () => 'Collateralization above the configured threshold triggers automatically without extra clicks when enabled at registration.',
  },
  {
    id: 'pro-cross-swap',
    chapter: 'Markets',
    title: 'Cross-Jurisdiction swaps & order book',
    guide(ctx) {
      return wayTo(ctx, '/swap') ?? {
        target: ctx.dom.has('orderbook') ? 'orderbook' : 'swap-cross-mode',
        text: 'Switch to Cross-Jurisdiction swaps to trade across Ethereum, TRON, and Tempo using hash-ladder pull clearing. Tap a book row to fill the limit price.',
      };
    },
    more: () => 'Cross-J swaps settle both legs or neither; keep your wallet open while clearing an active swap.',
  },
  {
    id: 'pro-jbatch',
    chapter: 'Execution',
    title: 'J-batch & gas preview',
    guide(ctx) {
      return wayTo(ctx, '/batch') ?? {
        target: ctx.dom.has('batch-broadcast') ? 'batch-broadcast' : ctx.dom.has('pending-batch') ? 'pending-batch' : 'batch-empty',
        text: ctx.dom.has('batch-broadcast')
          ? 'Review queued on-chain operations and worst-case gas fees, then broadcast the J-batch yourself.'
          : 'Queued deposits, collateral moves, and dispute actions batch into one atomic on-chain transaction here.',
      };
    },
    more: () => 'Batching cuts gas overhead and keeps Entity nonces strictly ordered across every Jurisdiction.',
  },
  {
    id: 'pro-dispute-watch',
    chapter: 'Security',
    title: 'Dispute replay & Watchtower coverage',
    guide(ctx) {
      return wayTo(ctx, '/sovereignty') ?? {
        target: ctx.dom.has('sovereignty-watchtower') ? 'sovereignty-watchtower' : 'evidence-export',
        text: 'Verify that every open Account is backed up on your Watchtower and export signed recovery evidence anytime.',
      };
    },
    more: () => 'A Watchtower protects offline liveness only — it never starts unilateral disputes or gains cross-swap rights.',
  },
  {
    id: 'pro-companies',
    chapter: 'Governance',
    title: 'Formation & boardroom voting',
    guide(ctx) {
      return wayTo(ctx, '/ownership') ?? {
        target: ctx.dom.has('corporate-passport') ? 'corporate-passport' : 'formation-open-form',
        text: 'Form Delaware-style numbered Entities with fixed 100B CONTROL/DIVIDEND cap tables and opt-in 60-day Foundation recovery.',
      };
    },
    more: () => 'Switch to the Company Formation tutorial for a dedicated 7-step walkthrough of the Entity charter and cap table.',
  },
  {
    id: 'pro-clause-lab',
    chapter: 'Programmable',
    title: 'Clause Lab sandbox',
    guide(ctx) {
      return wayTo(ctx, '/manage/clauses') ?? {
        target: ctx.dom.has('custom-compile') ? 'custom-compile' : 'custom-expert-warning',
        text: 'Test Solidity clauses and ABI encoding previews in Clause Lab. Opaque custom contracts stay closed on live Accounts to keep dispute gas bounded.',
      };
    },
    more: () => 'Every live Account clause must preserve exact gas bounds and deterministic TypeScript/Rust parity.',
  },
  {
    id: 'pro-copilot',
    chapter: 'Copilot',
    title: 'Foldable AI Treasury Copilot (⌘J)',
    guide(ctx) {
      return wayTo(ctx, '/copilot') ?? {
        target: ctx.dom.has('copilot-input') ? 'copilot-input' : 'nav-copilot',
        text: 'Press ⌘J anywhere to fold Copilot into a side drawer, or ⇧⌘J for full screen. Copilot can explain state and spotlight controls without ever clicking for you.',
      };
    },
    more: () => 'Configure your preferred OpenAI-compatible, Ollama, or Anthropic-compatible provider directly inside Copilot settings.',
  },
  {
    id: 'pro-inspector',
    chapter: 'Observability',
    title: 'Inspector, graph & solvency proof',
    guide(ctx) {
      return wayTo(ctx, '/inspector') ?? {
        target: ctx.dom.has('inspector-solvency') ? 'inspector-solvency' : ctx.dom.has('pro-graph-inspector') ? 'pro-graph-inspector' : 'inspector-tab-graph',
        text: 'Inspect the live Entity/Account topology graph, decode raw IndexedDB/WAL blobs, verify WAL integrity, and audit per-token solvency.',
      };
    },
    more: () => 'Every committed frame remains cryptographically verifiable from the local database without trusting a remote indexer.',
  },
];
