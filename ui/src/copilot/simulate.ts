import type { CopilotDraftClauseAction, CopilotDraftTxAction } from './protocol';
import { manageHref } from '../components/account/manage-parts';
import type { TokenCatalogEntry } from '../runtime/token-meta';

export type DraftRouteHandoff = Readonly<{
  path: string;
  label: string;
  /** What the draft names and this network does not have, so the person fills it in. */
  missing?: string;
  state?: Readonly<Record<string, unknown>>;
}>;

type Params = Readonly<Record<string, unknown>>;

const safeString = (value: unknown, max = 200): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

const safeDecimal = (value: unknown): string | undefined => {
  const text = typeof value === 'number' ? value.toString() : typeof value === 'string' ? value.trim() : '';
  return text.length <= 64 && /^\d+(\.\d+)?$/.test(text) ? text : undefined;
};

const first = (params: Params, keys: readonly string[]): unknown => keys.map(key => params[key]).find(value => value !== undefined);

/** A token of this network by its number or its only symbol. A number and a symbol that disagree name none. */
const draftToken = (params: Params, idKey: string, symbolKeys: readonly string[], catalog: readonly TokenCatalogEntry[]) => {
  const named = first(params, symbolKeys);
  const id = params[idKey] ?? (typeof named === 'number' ? named : undefined);
  const symbol = safeString(named, 128);
  if (id === undefined && symbol === undefined) return { known: null, asked: null };
  const [match, another] = catalog.filter(token =>
    (id === undefined || token.tokenId === id) && (symbol === undefined || token.symbol.toLowerCase() === symbol.toLowerCase()));
  return { known: match && !another ? match.tokenId : null, asked: symbol ?? `number ${String(id)}` };
};

const link = (path: string, query: Readonly<Record<string, string | number | null | undefined>>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== null && value !== undefined) search.set(key, String(value));
  return search.size > 0 ? `${path}?${search}` : path;
};

const entityIdOf = (value: unknown): string | undefined => {
  const id = safeString(value)?.toLowerCase();
  return id && /^0x[0-9a-f]{64}$/.test(id) ? id : undefined;
};

/**
 * Maps a read-only Copilot draft to the link of the wallet screen where a person reviews and signs it. An amount goes
 * along only with its token: 100 of one token must never stand in the form as 100 of another.
 */
export function resolveDraftHandoff(action: CopilotDraftTxAction, catalog: readonly TokenCatalogEntry[]): DraftRouteHandoff {
  const { kind, params } = action;
  const token = draftToken(params, 'tokenId', ['token', 'symbol', 'tokenSymbol'], catalog);
  const amount = safeDecimal(params['amount']);
  const lacks = (...asked: Array<ReturnType<typeof draftToken>>): { missing?: string } => {
    const names = asked.filter(entry => entry.asked !== null && entry.known === null).map(entry => entry.asked);
    if (names.length > 0) return { missing: `This network has no single token ${names.join(' or ')}. Choose the token and the amount yourself.` };
    return amount && asked[0]?.known === null ? { missing: 'The draft names no token. Choose the token and the amount yourself.' } : {};
  };
  switch (kind) {
    case 'pay':
      return {
        path: link('/pay', {
          to: safeString(first(params, ['to', 'recipient', 'counterpartyId']), 128),
          token: token.known,
          amount: token.known === null ? null : amount,
          desc: safeString(first(params, ['memo', 'note']), 280),
        }),
        label: 'Open in Pay to review & sign',
        ...lacks(token),
      };
    case 'swap': {
      const give = draftToken(params, 'fromTokenId', ['fromToken'], catalog);
      const want = draftToken(params, 'toTokenId', ['toToken'], catalog);
      return {
        path: link('/swap', {
          hub: entityIdOf(first(params, ['hubId', 'counterpartyId'])),
          give: give.known,
          want: want.known,
          amount: give.known === null ? null : amount,
        }),
        label: 'Open in Swap to set the price & sign',
        ...lacks(give, want),
      };
    }
    case 'move':
      return {
        path: link('/move', {
          from: safeString(params['from'], 16),
          to: safeString(params['to'], 16),
          token: token.known,
          amount: token.known === null ? null : amount,
          account: entityIdOf(first(params, ['hubId', 'counterpartyId'])),
        }),
        label: 'Open in Move to review & sign',
        ...lacks(token),
      };
    case 'credit_limit':
    case 'collateral':
    case 'dispute_sim': {
      const account = entityIdOf(first(params, ['counterpartyId', 'hubId']));
      if (!account) return { path: '/manage', label: 'Choose an account' };
      // The balance offers a simulation. Manage > Dispute prepares a real dispute.
      if (kind === 'dispute_sim') return {
        path: link(`/accounts/${account}`, { token: token.known }),
        label: 'Open balances to simulate a dispute',
      };
      return {
        path: manageHref(account, kind === 'credit_limit' ? 'all' : 'collateral', token.known ?? undefined),
        label: kind === 'credit_limit' ? 'Choose who may owe whom and set the limit' : 'Review collateral and enter the amount',
        ...lacks(token),
      };
    }
  }
}

export function resolveClauseHandoff(action: CopilotDraftClauseAction): DraftRouteHandoff {
  return {
    path: '/manage/clauses',
    label: 'Open in Clause Lab to compile & review',
    state: {
      draftSource: action.soliditySource.slice(0, 64_000),
      contractName: safeString(action.contractName, 80) ?? 'CustomClause',
    },
  };
}
