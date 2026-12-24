import { ethers } from 'ethers';
import type { JAdapter } from '../../../../jurisdiction/adapter';
import { DEPOSITORY_BATCH_HANKO_DOMAIN } from '../../../../hanko/onchain-domain';
import { requireBoundaryRecord } from '../../../../protocol/boundary-validation';

/** The launcher shows the words behind this code to the person who started the node. */
const refuse = (reason: string): never => {
  throw new Error(`PUBLISHED_STACK_REFUSED:${reason}`);
};

export const assertPublishedChain = (publishedChainId: number, actualChainId: number): void => {
  if (publishedChainId !== actualChainId) {
    refuse(`The chain server runs chain ${actualChainId}, but the published contracts are on chain ${publishedChainId}.`);
  }
};

/**
 * A node on published contracts is a stranger to them. It never administers them, so it asks only what anyone may read.
 * The adapter has already proven the code at all four addresses and the link between Depository and EntityRegistry.
 */
export const assertPublishedContractStack = async (adapter: JAdapter): Promise<void> => {
  const { depository, entityRegistry, provider, addresses } = adapter;
  for (const [name, address, abi] of [
    ['Depository', addresses.depository, depository.interface],
    ['EntityRegistry', addresses.entityRegistry, entityRegistry.interface],
  ] as const) {
    const code = await provider.getCode(address);
    // The compiler drops leading zero bytes of a selector.
    abi.forEachFunction(fn => {
      if (!code.includes(fn.selector.slice(2).replace(/^(00)+/, ''))) {
        refuse(`The published ${name} has another version than this program: it does not know ${fn.name}.`);
      }
    });
  }
  if (await depository.DOMAIN_SEPARATOR() !== DEPOSITORY_BATCH_HANKO_DOMAIN) {
    refuse('The published Depository accepts signatures of another protocol version.');
  }
  if (ethers.getAddress(await depository.clauseEvaluator()) !== ethers.getAddress(addresses.clauseEvaluator)) {
    refuse('The published Depository works with another ClauseEvaluator than the published one.');
  }
  if (await depository.getTokensLength() < 1n) refuse('The published Depository lists no token.');
};

export const fetchRpcCode = async (
  rpcUrl: string,
  address: string,
  timeoutMs = 10_000,
): Promise<string> => {
  if (!ethers.isAddress(address)) {
    throw new Error(`INVALID_PREDEPLOYED_ADDRESS:${String(address)}`);
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getCode',
        params: [address, 'latest'],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`ETH_GET_CODE_HTTP_${response.status}`);
    }

    const body = requireBoundaryRecord(await response.json(), 'ETH_GET_CODE_INVALID_RESPONSE');
    const error = body['error'];
    if (error !== undefined) {
      const errorRecord = requireBoundaryRecord(error, 'ETH_GET_CODE_INVALID_RESPONSE');
      const message = typeof errorRecord['message'] === 'string' ? errorRecord['message'] : 'unknown';
      throw new Error(`ETH_GET_CODE_RPC:${message}`);
    }
    if (typeof body['result'] !== 'string') {
      throw new Error('ETH_GET_CODE_INVALID_RESULT');
    }
    return body['result'];
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      throw new Error(`ETH_GET_CODE_TIMEOUT:${address}`);
    }
    throw error;
  } finally {
    clearTimeout(timeoutHandle);
  }
};
