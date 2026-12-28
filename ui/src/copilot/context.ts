import { buildPendingBatchState } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { hasOpenDispute } from '../runtime/financial/manage-accounts';
import type { WalletView } from '../runtime/views';
import { formatAmount } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { usdOf } from '../runtime/financial/prices';

export type CopilotVisibleTarget = Readonly<{ id: string; label: string }>;

export type CopilotLiveContext = Readonly<{
  screen: Readonly<{
    pathname: string;
    title: string;
    visibleTargets: readonly CopilotVisibleTarget[];
  }>;
  entity: Readonly<{
    label: string;
    entityIdShort: string;
    jurisdiction: string;
    chainId: number | string | null;
    isHub: boolean;
    frameHeight: number;
    boardSeats: number;
  }> | null;
  treasury: Readonly<{
    usd: Readonly<{
      net: number;
      onchain: number;
      reserve: number;
      secured: number;
      risk: number;
      owed: number;
      sendCapacity: number;
      receiveCapacity: number;
    }>;
    tokens: readonly Readonly<{ symbol: string; net: string; reserve: string; onchain: string }>[];
    accounts: readonly Readonly<{
      label: string;
      counterpartyId: string;
      isHub: boolean;
      dispute: string;
      settlement: string;
      netUsd: number;
      unsecuredRiskUsd: number;
    }>[];
  }> | null;
  alerts: Readonly<{
    pendingJBatch: boolean;
    activeDisputeCount: number;
    votesWanted: number;
  }>;
}>;

const MAX_CONTEXT_CHARS = 2_200;
const FORBIDDEN_KEY_PATTERN = /"(seed|mnemonic|privateKey|authKey|capability|sessionSeeds|runtimeSeed|password|apiKey|secret)"\s*:/i;
const BIP39_RUN_PATTERN = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/;

/** Hard tripwire: refuse to transmit anything resembling keys, seeds, or secrets. */
export function assertContextSafe(serialized: string): void {
  if (FORBIDDEN_KEY_PATTERN.test(serialized)) {
    throw new Error('COPILOT_SECRET_LEAK_BLOCKED:forbidden-key');
  }
  if (BIP39_RUN_PATTERN.test(serialized)) {
    throw new Error('COPILOT_SECRET_LEAK_BLOCKED:possible-mnemonic');
  }
}

const shortId = (id: string): string =>
  id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function collectVisibleGuideTargets(limit = 30): CopilotVisibleTarget[] {
  if (typeof document === 'undefined') return [];
  const root = document.querySelector<HTMLElement>('dialog[open]')
    ?? document.querySelector<HTMLElement>('.ledger-content')
    ?? document.body;
  const nodes = root.querySelectorAll<HTMLElement>('[data-guide-target], [data-testid]');
  const seen = new Set<string>();
  const out: CopilotVisibleTarget[] = [];
  for (const node of nodes) {
    if (out.length >= limit) break;
    const id = node.dataset['guideTarget'] ?? node.dataset['testid'];
    if (!id || seen.has(id) || id.startsWith('copilot-')) continue;
    if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) continue;
    const label = (node.getAttribute('aria-label') || node.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 48);
    if (!label) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

export function buildCopilotLiveContext(input: Readonly<{
  pathname: string;
  wallet: WalletView | null;
  visibleTargets?: readonly CopilotVisibleTarget[];
}>): CopilotLiveContext {
  const wallet = input.wallet;
  const core = wallet?.frame?.activeEntity?.core;
  const config = core?.config;
  const j = config?.jurisdiction;
  const accounts = wallet?.accounts ?? [];
  const accountUsd = (account: (typeof accounts)[number]) => {
    let net = 0;
    let risk = 0;
    for (const token of account.tokens) {
      net += usdOf(token.tokenId, token.signed);
      if (token.derived.outPeerCredit > 0n) risk += usdOf(token.tokenId, token.derived.outPeerCredit);
    }
    return { net, risk };
  };
  const sortedAccounts = accounts
    .map(account => ({ account, usd: accountUsd(account) }))
    .sort((a, b) => Math.abs(b.usd.net) - Math.abs(a.usd.net))
    .slice(0, 12)
    .map(({ account, usd }) => ({
      label: account.label.slice(0, 32),
      counterpartyId: account.counterpartyId,
      isHub: account.isHub,
      dispute: account.dispute ?? 'none',
      settlement: account.settlement ?? 'none',
      netUsd: round2(usd.net),
      unsecuredRiskUsd: round2(usd.risk),
    }));

  const tokens = (wallet?.totals ?? [])
    .filter(total => total.active)
    .slice(0, 8)
    .map(total => {
      const meta = getTokenMeta(total.tokenId);
      return {
        symbol: meta.symbol,
        net: formatAmount(total.net, meta.decimals, Math.min(4, meta.decimals)),
        reserve: formatAmount(total.reserve, meta.decimals, Math.min(4, meta.decimals)),
        onchain: formatAmount(total.onchain, meta.decimals, Math.min(4, meta.decimals)),
      };
    });

  const activeDisputeCount = accounts.filter(a => hasOpenDispute(a)).length;
  const pendingJBatch = Boolean(
    (core?.jBatchState ? buildPendingBatchState(core.jBatchState).mode !== null : false)
    || (core?.jBatchState?.recoveryBatches?.length ?? 0) > 0,
  );
  const title = typeof document !== 'undefined' ? (document.querySelector('h1')?.textContent?.trim() ?? '') : '';

  return {
    screen: {
      pathname: input.pathname,
      title: title.slice(0, 60),
      visibleTargets: input.visibleTargets ?? collectVisibleGuideTargets(),
    },
    entity: wallet
      ? {
          label: wallet.name.slice(0, 40),
          entityIdShort: shortId(wallet.entityId),
          jurisdiction: wallet.jurisdiction,
          chainId: j?.chainId ?? null,
          isHub: wallet.hubs.has(wallet.entityId.toLowerCase()) || wallet.summaries.some(s => s.entityId.toLowerCase() === wallet.entityId.toLowerCase() && s.isHub === true),
          frameHeight: core?.height ?? 0,
          boardSeats: config?.validators?.length ?? 0,
        }
      : null,
    treasury: wallet
      ? {
          usd: {
            net: round2(wallet.usd.net),
            onchain: round2(wallet.usd.onchain),
            reserve: round2(wallet.usd.reserve),
            secured: round2(wallet.usd.secured),
            risk: round2(wallet.usd.risk),
            owed: round2(wallet.usd.owed),
            sendCapacity: round2(wallet.usd.sendCapacity),
            receiveCapacity: round2(wallet.usd.receiveCapacity),
          },
          tokens,
          accounts: sortedAccounts,
        }
      : null,
    alerts: {
      pendingJBatch,
      activeDisputeCount,
      votesWanted:
        wallet?.summaries.find(s => s.entityId.toLowerCase() === wallet.entityId.toLowerCase())?.votesWanted ?? 0,
    },
  };
}

export function serializeCopilotContext(context: CopilotLiveContext): string {
  const full = JSON.stringify(context);
  assertContextSafe(full);
  if (full.length <= MAX_CONTEXT_CHARS) return full;
  // Progressively trim optional sections so the serialized context is ALWAYS valid JSON <= MAX_CONTEXT_CHARS.
  const candidates: CopilotLiveContext[] = [
    {
      ...context,
      screen: { ...context.screen, visibleTargets: context.screen.visibleTargets.slice(0, 14) },
      treasury: context.treasury
        ? { ...context.treasury, accounts: context.treasury.accounts.slice(0, 6), tokens: context.treasury.tokens.slice(0, 4) }
        : null,
    },
    {
      ...context,
      screen: { ...context.screen, visibleTargets: context.screen.visibleTargets.slice(0, 6) },
      treasury: context.treasury
        ? { ...context.treasury, accounts: context.treasury.accounts.slice(0, 2), tokens: context.treasury.tokens.slice(0, 2) }
        : null,
    },
    {
      ...context,
      screen: { ...context.screen, visibleTargets: [] },
      treasury: context.treasury
        ? { ...context.treasury, accounts: [], tokens: [] }
        : null,
    },
    {
      ...context,
      screen: { ...context.screen, title: context.screen.title.slice(0, 40), visibleTargets: [] },
      treasury: null,
    },
    {
      screen: { pathname: context.screen.pathname.slice(0, 80), title: '', visibleTargets: [] },
      entity: context.entity
        ? { ...context.entity, label: context.entity.label.slice(0, 24), jurisdiction: context.entity.jurisdiction.slice(0, 24) }
        : null,
      treasury: null,
      alerts: context.alerts,
    },
  ];
  for (const candidate of candidates) {
    const serialized = JSON.stringify(candidate);
    assertContextSafe(serialized);
    if (serialized.length <= MAX_CONTEXT_CHARS) return serialized;
  }
  const minimal = JSON.stringify({
    screen: { pathname: '/', title: '', visibleTargets: [] },
    entity: null,
    treasury: null,
    alerts: context.alerts,
  });
  assertContextSafe(minimal);
  return minimal;
}
