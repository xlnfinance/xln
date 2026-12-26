import { getJson } from '../http';
import { decodeLendingState, type LendingState } from './lending';

export async function fetchLendingState(input: {
  hubEntityId: string;
  userEntityId: string;
  tokenId: number;
  requestId?: string;
  apiBase?: string | undefined;
}): Promise<LendingState> {
  const result = await getJson('/api/lending/state', {
    hubEntityId: input.hubEntityId,
    userEntityId: input.userEntityId,
    tokenId: String(input.tokenId),
    ...(input.requestId ? { requestId: input.requestId } : {}),
  }, input.apiBase);
  return decodeLendingState(result, input);
}

export type HubLendingStateResult =
  | { hubEntityId: string; ok: true; state: LendingState }
  | { hubEntityId: string; ok: false; error: string };

/** Query every hub in parallel so Lending can rank offers at the Entity level. */
export async function fetchAllHubLendingStates(input: {
  hubEntityIds: readonly string[];
  userEntityId: string;
  tokenId: number;
  apiBase?: string | undefined;
}): Promise<HubLendingStateResult[]> {
  const settled = await Promise.allSettled(
    input.hubEntityIds.map(hubEntityId =>
      fetchLendingState({
        hubEntityId,
        userEntityId: input.userEntityId,
        tokenId: input.tokenId,
        apiBase: input.apiBase,
      }),
    ),
  );
  return settled.flatMap((result, index): HubLendingStateResult[] => {
    const hubEntityId = input.hubEntityIds[index];
    if (!hubEntityId) return [];
    if (result.status === 'fulfilled') return [{ hubEntityId, ok: true, state: result.value }];
    return [{ hubEntityId, ok: false, error: result.reason instanceof Error ? result.reason.message : String(result.reason) }];
  });
}

