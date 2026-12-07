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

