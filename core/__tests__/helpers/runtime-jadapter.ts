import { startAnvil, stopAnvil, waitForRpcReady } from '../../scripts/operations/settlement/rpc-settlement-anvil';
import { reservePort } from './process/free-port';

export const startRuntimeAdapterRpc = async () => {
  const port = await reservePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const anvil = await startAnvil({ chainId: 31337, port });
  try {
    await waitForRpcReady(rpcUrl);
    return { rpcUrl, child: anvil.child, close: () => stopAnvil(anvil, false) };
  } catch (error) {
    await stopAnvil(anvil, false);
    throw error;
  }
};
