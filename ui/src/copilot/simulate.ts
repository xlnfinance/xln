import type { CopilotDraftClauseAction, CopilotDraftTxAction } from './protocol';

export type DraftRouteHandoff = Readonly<{
  path: string;
  label: string;
  state?: Readonly<Record<string, unknown>>;
}>;

const safeString = (value: unknown, max = 200): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

const safeDecimal = (value: unknown): string | undefined => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return undefined;
    const str = value.toString();
    return /^\d+(\.\d+)?$/.test(str) ? str : undefined;
  }
  const s = safeString(value, 64);
  return s && /^\d+(\.\d+)?$/.test(s) ? s : undefined;
};

const sanitizeDraftParams = (params: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => {
  const out: Record<string, unknown> = {};
  for (const key of ['to', 'recipient', 'counterpartyId', 'hubId', 'from', 'token', 'symbol', 'tokenSymbol', 'fromToken', 'toToken', 'memo', 'note']) {
    const val = safeString(params[key], key === 'memo' || key === 'note' ? 280 : 128);
    if (val !== undefined) out[key] = val;
  }
  for (const key of ['amount', 'limitPrice', 'rate', 'creditLimit', 'collateral']) {
    const val = safeDecimal(params[key]);
    if (val !== undefined) out[key] = val;
  }
  for (const key of ['tokenId', 'fromTokenId', 'toTokenId']) {
    const val = params[key];
    if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) out[key] = val;
  }
  return out;
};

/** Maps a read-only Copilot draft to the canonical wallet screen for human review & signing. */
export function resolveDraftHandoff(action: CopilotDraftTxAction): DraftRouteHandoff {
  const { kind, params } = action;
  const safeParams = sanitizeDraftParams(params);
  switch (kind) {
    case 'pay':
      return {
        path: '/pay',
        label: 'Open in Pay to review & sign',
        state: { draft: safeParams },
      };
    case 'swap':
      return {
        path: '/swap',
        label: 'Open in Swap to review & sign',
        state: { draft: safeParams },
      };
    case 'move':
      return {
        path: '/move',
        label: 'Open in Move to review & sign',
        state: { draft: safeParams },
      };
    case 'credit_limit':
    case 'collateral':
    case 'dispute_sim': {
      const counterparty = typeof safeParams['counterpartyId'] === 'string' && safeParams['counterpartyId']
        ? `/accounts/${encodeURIComponent(safeParams['counterpartyId'])}`
        : '/manage';
      return {
        path: counterparty,
        label: kind === 'dispute_sim' ? 'Open Account to simulate dispute' : 'Open Account to review & sign',
        state: { draft: safeParams, kind },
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
