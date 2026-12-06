import { id, isAddress } from 'ethers';
import { safeStringify } from '../../protocol/serialization';

const WATCHTOWER_MIN_SEQUENCE_SELECTOR = id('watchtowerMinSequence(bytes32)').slice(0, 10);

/** Read `EntityRegistry.watchtowerMinSequence(entityId)` via JSON-RPC; throws on RPC/payload failure. */
export async function readOnchainWatchtowerMinSequence(
  rpcUrl: string,
  entityRegistryAddress: string | undefined,
  entityId: string,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  if (!rpcUrl || !entityRegistryAddress || !isAddress(entityRegistryAddress)) {
    throw new Error(`WATCHTOWER_MIN_SEQUENCE_INPUT_INVALID:${entityId}`);
  }
  if (!/^0x[0-9a-f]{64}$/i.test(entityId)) {
    throw new Error(`WATCHTOWER_MIN_SEQUENCE_ENTITY_INVALID:${entityId}`);
  }
  const response = await fetchFn(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: entityRegistryAddress, data: `${WATCHTOWER_MIN_SEQUENCE_SELECTOR}${entityId.slice(2)}` }, 'latest'],
    }),
  });
  if (!response.ok) {
    throw new Error(`WATCHTOWER_MIN_SEQUENCE_HTTP_FAILED:${response.status}`);
  }
  const body = (await response.json()) as { result?: unknown; error?: { message?: string; code?: number } };
  if (body.error) {
    throw new Error(`WATCHTOWER_MIN_SEQUENCE_RPC_ERROR:${String(body.error.message ?? body.error.code ?? 'unknown')}`);
  }
  if (typeof body.result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(body.result)) {
    throw new Error(`WATCHTOWER_MIN_SEQUENCE_RESULT_INVALID:${String(body.result)}`);
  }
  const value = BigInt(body.result);
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`WATCHTOWER_MIN_SEQUENCE_OVERFLOW:${value.toString()}`);
  }
  return Number(value);
}
