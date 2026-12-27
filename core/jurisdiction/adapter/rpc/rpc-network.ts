import { assertArgument } from 'ethers';

export type RpcChainIdReader = {
  send(method: string, params: readonly unknown[]): Promise<unknown>;
};

const RPC_HEX_QUANTITY_RE = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;

export const assertRpcChainIdRaw = (raw: unknown, configuredChainId: number): number => {
  if (typeof raw !== 'string' || !RPC_HEX_QUANTITY_RE.test(raw)) {
    throw new Error(`[JAdapter:rpc] chainId invalid: config=${configuredChainId} rpc=${String(raw)}`);
  }
  const actualBig = BigInt(raw);
  if (actualBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`[JAdapter:rpc] chainId out of range: config=${configuredChainId} rpc=${raw}`);
  }
  const actualChainId = Number(actualBig);
  assertArgument(
    actualChainId === Number(configuredChainId),
    `[JAdapter:rpc] chainId mismatch: config=${configuredChainId} rpc=${actualChainId}. Refusing to sign/submit.`,
    'chainId',
    configuredChainId,
  );
  return actualChainId;
};

export const readAndAssertRpcChainId = async (
  provider: RpcChainIdReader,
  configuredChainId: number,
): Promise<number> => assertRpcChainIdRaw(await provider.send('eth_chainId', []), configuredChainId);
