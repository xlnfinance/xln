import { assertArgument } from 'ethers';

export type RpcChainIdReader = {
  send(method: string, params: readonly unknown[]): Promise<unknown>;
};

export const assertRpcChainIdRaw = (raw: unknown, configuredChainId: number): number => {
  const actualChainId = Number(BigInt(String(raw)));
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
