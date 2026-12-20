import { id, isAddress } from 'ethers';
import { safeStringify } from '../../protocol/serialization';

const WATCHTOWER_MIN_SEQUENCE_SELECTOR = id('watchtowerMinSequence(bytes32)').slice(0, 10);
const WATCHTOWER_PAIR_MIN_SEQUENCE_SELECTOR = id('watchtowerPairMinSequence(bytes32,bytes32)').slice(0, 10);

async function readSequenceWord(
  rpcUrl: string,
  entityRegistryAddress: string,
  data: string,
  prefix: string,
  fetchFn: typeof fetch,
): Promise<number> {
  const response = await fetchFn(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: entityRegistryAddress, data }, 'latest'],
    }),
  });
  if (!response.ok) {
    throw new Error(`${prefix}_HTTP_FAILED:${response.status}`);
  }
  const body = (await response.json()) as { result?: unknown; error?: { message?: string; code?: number } };
  if (body.error) {
    throw new Error(`${prefix}_RPC_ERROR:${String(body.error.message ?? body.error.code ?? 'unknown')}`);
  }
  if (typeof body.result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(body.result)) {
    throw new Error(`${prefix}_RESULT_INVALID:${String(body.result)}`);
  }
  const value = BigInt(body.result);
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${prefix}_OVERFLOW:${value.toString()}`);
  }
  return Number(value);
}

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
  return readSequenceWord(
    rpcUrl,
    entityRegistryAddress,
    `${WATCHTOWER_MIN_SEQUENCE_SELECTOR}${entityId.slice(2)}`,
    'WATCHTOWER_MIN_SEQUENCE',
    fetchFn,
  );
}

/** Read `EntityRegistry.watchtowerPairMinSequence(entityId, counterentity)` via JSON-RPC; throws on RPC/payload failure. */
export async function readOnchainWatchtowerPairMinSequence(
  rpcUrl: string,
  entityRegistryAddress: string | undefined,
  entityId: string,
  counterentity: string,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  if (!rpcUrl || !entityRegistryAddress || !isAddress(entityRegistryAddress)) {
    throw new Error(`WATCHTOWER_PAIR_MIN_SEQUENCE_INPUT_INVALID:${entityId}`);
  }
  if (!/^0x[0-9a-f]{64}$/i.test(entityId) || !/^0x[0-9a-f]{64}$/i.test(counterentity)) {
    throw new Error(`WATCHTOWER_PAIR_MIN_SEQUENCE_ENTITY_INVALID:${entityId}:${counterentity}`);
  }
  return readSequenceWord(
    rpcUrl,
    entityRegistryAddress,
    `${WATCHTOWER_PAIR_MIN_SEQUENCE_SELECTOR}${entityId.slice(2)}${counterentity.slice(2)}`,
    'WATCHTOWER_PAIR_MIN_SEQUENCE',
    fetchFn,
  );
}

/** A board may rotate back to the same validators. Its activation epoch still changes. */
export async function readOnchainBoardEpoch(
  rpcUrl: string,
  registry: string,
  entityId: string,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  if (!rpcUrl || !isAddress(registry) || !/^0x[0-9a-f]{64}$/i.test(entityId)) {
    throw new Error('WATCHTOWER_BOARD_EPOCH_INPUT_INVALID');
  }
  return readSequenceWord(
    rpcUrl, registry, id('boardEpochs(bytes32)').slice(0, 10) + entityId.slice(2), 'WATCHTOWER_BOARD_EPOCH', fetchFn,
  );
}
