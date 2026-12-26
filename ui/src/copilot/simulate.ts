import type { CopilotDraftClauseAction, CopilotDraftTxAction } from './protocol';

export type DraftRouteHandoff = Readonly<{
  path: string;
  label: string;
  state?: Readonly<Record<string, unknown>>;
}>;

/** Maps a read-only Copilot draft to the canonical wallet screen for human review & signing. */
export function resolveDraftHandoff(action: CopilotDraftTxAction): DraftRouteHandoff {
  const { kind, params } = action;
  switch (kind) {
    case 'pay':
      return {
        path: '/pay',
        label: 'Open in Pay to review & sign',
        state: { draft: params },
      };
    case 'swap':
      return {
        path: '/swap',
        label: 'Open in Swap to review & sign',
        state: { draft: params },
      };
    case 'move':
      return {
        path: '/move',
        label: 'Open in Move to review & sign',
        state: { draft: params },
      };
    case 'credit_limit':
    case 'collateral':
    case 'dispute_sim': {
      const counterparty = typeof params['counterpartyId'] === 'string' && params['counterpartyId']
        ? `/accounts/${encodeURIComponent(params['counterpartyId'])}`
        : '/manage';
      return {
        path: counterparty,
        label: kind === 'dispute_sim' ? 'Open Account to simulate dispute' : 'Open Account to review & sign',
        state: { draft: params, kind },
      };
    }
  }
}

export function resolveClauseHandoff(action: CopilotDraftClauseAction): DraftRouteHandoff {
  return {
    path: '/manage/clauses',
    label: 'Open in Clause Lab to compile & review',
    state: {
      draftSource: action.soliditySource,
      contractName: action.contractName,
    },
  };
}
