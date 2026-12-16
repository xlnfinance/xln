import { ethers } from 'ethers';
import { ERC20Mock__factory } from '../../../../../jurisdictions/typechain-types/index.ts';
import type { JAdapter, JTokenInfo } from '../../../../jurisdiction/adapter/types';
import type { ExternalWalletApiContext } from './context';
import {
  FaucetTxWaitError,
  requireFaucetWalletBalances,
  toErc20ContractRunner,
  waitForFaucetTx,
  type WaitableTransaction,
  withFaucetWalletLock,
} from './faucet-wallet';
import { createJsonResponse, externalWalletLog, readFaucetBody, readGasFaucetBody, RequestBodyError } from './http';
import { parsePositiveDecimalUnits } from '../../../../protocol/boundary/positive-decimal';
import { BoundedLockBusyError } from '../../../../support/locks/bounded-lock';

/** Typed answers for the faucet's own known conditions; anything else stays a 500. */
const faucetKnownFailureResponse = (context: ExternalWalletApiContext, error: unknown): Response | null => {
  if (error instanceof RequestBodyError) {
    return createJsonResponse(context.jsonHeaders, { error: error.message, code: error.code }, error.status);
  }
  if (error instanceof FaucetTxWaitError) {
    const pending = error.code === 'FAUCET_TX_PENDING';
    return createJsonResponse(context.jsonHeaders, {
      error: error.message,
      code: error.code,
      txHash: error.txHash,
      retryable: pending,
    }, pending ? 504 : 500);
  }
  if (!(error instanceof BoundedLockBusyError)) return null;
  return createJsonResponse(context.jsonHeaders, {
    error: 'Faucet is busy; retry later',
    code: 'FAUCET_BUSY',
    reason: error.code,
    retryable: true,
  }, error.code === 'LOCK_QUEUE_FULL' ? 429 : 503);
};

// A malformed amount reached parseUnits/parseEther and surfaced as a 500.
const requireFaucetAmountUnits = (amount: string, decimals: number): bigint => {
  const units = parsePositiveDecimalUnits(amount, decimals);
  if (units === null) {
    throw new RequestBodyError(400, 'FAUCET_AMOUNT_INVALID', `expected-positive-decimal-within-${decimals}-decimals`);
  }
  return units;
};

interface Erc20FaucetRequest {
  jurisdiction?: string;
  requestId: string;
  userAddress: string;
  tokenSymbol: string;
  amount: string;
  amountWei: bigint;
  token: JTokenInfo;
}

const emitErc20Delivered = (
  context: ExternalWalletApiContext,
  request: Erc20FaucetRequest,
  details: Record<string, unknown>,
): void => {
  context.emitDebugEvent({
    event: 'debug_event',
    runtimeId: context.getRuntimeId(),
    status: 'delivered',
    reason: 'FAUCET_ERC20_OK',
    details: {
      requestId: request.requestId,
      userAddress: request.userAddress,
      tokenSymbol: request.tokenSymbol,
      amount: request.amount,
      ...details,
    },
  });
};

const handleBrowserVmErc20Faucet = (
  context: ExternalWalletApiContext,
  adapter: JAdapter,
  request: Erc20FaucetRequest,
): Promise<Response> =>
  withFaucetWalletLock(context, adapter, async () => {
    const funded = await context.fundBrowserVmWallet(request.userAddress, request.amountWei, request.token.symbol, adapter);
    if (!funded) {
      return createJsonResponse(context.jsonHeaders, { error: 'BrowserVM faucet unavailable' }, 503);
    }
    emitErc20Delivered(context, request, { transport: 'browservm' });
    return createJsonResponse(context.jsonHeaders, {
      success: true,
      type: 'erc20',
      amount: request.amount,
      tokenSymbol: request.tokenSymbol,
      userAddress: request.userAddress,
      requestId: request.requestId,
    });
  });

// Budget gas units at the provider's current fee cap, not a fixed ETH amount.
// One million units covers faucet sends; ten such budgets fund user operations.
const faucetGasBudget = async (adapter: JAdapter): Promise<{ reserve: bigint; grant: bigint }> => {
  const fees = await adapter.provider.getFeeData();
  const price = fees.maxFeePerGas ?? fees.gasPrice;
  if (price === null || price <= 0n) throw new Error('FAUCET_GAS_PRICE_UNAVAILABLE');
  const cap = parsePositiveDecimalUnits(process.env['XLN_FAUCET_MAX_GAS_AMOUNT'] ?? '0.1', 18);
  if (cap === null) throw new Error('FAUCET_CAP_INVALID');
  const reserve = price * 1_000_000n;
  const target = reserve * 10n;
  return { reserve, grant: target < cap ? target : cap };
};

const transferErc20AndGas = async (
  context: ExternalWalletApiContext,
  adapter: JAdapter,
  tokens: JTokenInfo[],
  request: Erc20FaucetRequest,
): Promise<Response> =>
  withFaucetWalletLock(context, adapter, async () => {
    const userEth = await adapter.provider.getBalance(request.userAddress);
    const gasBudget = await faucetGasBudget(adapter);
    const targetBalance = gasBudget.grant;
    const minBalance = targetBalance / 2n;
    const userTopup = userEth < minBalance ? targetBalance - userEth : 0n;
    const wallet = await requireFaucetWalletBalances(context, adapter, tokens, {
      requiredEth: gasBudget.reserve + userTopup,
      requiredTokenAddress: request.token.address,
      requiredTokenAmount: request.amountWei,
    });
    const contract = ERC20Mock__factory.connect(request.token.address, toErc20ContractRunner(wallet, 'faucetWallet'));
    const transferTx = await contract.transfer(request.userAddress, request.amountWei);
    const topupTx: WaitableTransaction | null =
      userTopup > 0n ? await wallet.sendTransaction({ to: request.userAddress, value: userTopup }) : null;
    if (topupTx) {
      externalWalletLog.debug('faucet.erc20.gas_topup_tx', {
        requestId: request.requestId,
        txHash: topupTx.hash,
      });
    }
    await Promise.all([
      waitForFaucetTx(transferTx, 'user-token-transfer', {
        requestId: request.requestId,
        userAddress: request.userAddress,
        tokenSymbol: request.tokenSymbol,
      }),
      ...(topupTx
        ? [
            waitForFaucetTx(topupTx, 'user-gas-topup', {
              requestId: request.requestId,
              userAddress: request.userAddress,
            }),
          ]
        : []),
    ]);
    const ethTxHash = topupTx?.hash ?? '';
    emitErc20Delivered(context, request, { txHash: transferTx.hash, ethTxHash });
    return createJsonResponse(context.jsonHeaders, {
      success: true,
      type: 'erc20',
      amount: request.amount,
      tokenSymbol: request.tokenSymbol,
      userAddress: request.userAddress,
      txHash: transferTx.hash,
      ethTxHash,
      requestId: request.requestId,
    });
  });

const parseErc20FaucetRequest = async (
  context: ExternalWalletApiContext,
  request: Request,
): Promise<{ tokens: JTokenInfo[]; request: Erc20FaucetRequest } | Response> => {
  const body = await readFaucetBody(request);
  if (!ethers.isAddress(body.userAddress)) {
    return createJsonResponse(context.jsonHeaders, { error: 'Invalid userAddress' }, 400);
  }
  const tokens = await context.getTokenCatalog(undefined, body.jurisdiction);
  const token = tokens.find(item => item.tokenType === 0 && item.symbol.toUpperCase() === body.tokenSymbol);
  if (!token) {
    return createJsonResponse(context.jsonHeaders, { error: `Token ${body.tokenSymbol} not found` }, 404);
  }
  if (!Number.isSafeInteger(token.decimals) || token.decimals < 0 || token.decimals > 255) {
    throw new Error(`FAUCET_TOKEN_DECIMALS_INVALID:${token.symbol}:${String(token.decimals)}`);
  }
  return {
    tokens,
    request: {
      ...body,
      requestId: crypto.randomUUID(),
      amountWei: requireFaucetAmountUnits(body.amount, token.decimals),
      token,
    },
  };
};

export const handleErc20Faucet = async (context: ExternalWalletApiContext, request: Request): Promise<Response> => {
  try {
    const parsed = await parseErc20FaucetRequest(context, request);
    if (parsed instanceof Response) return parsed;
    const adapter = context.getJAdapter(undefined, parsed.request.jurisdiction);
    if (!adapter) {
      return createJsonResponse(context.jsonHeaders, { error: 'J-adapter not initialized' }, 503);
    }
    context.emitDebugEvent({
      event: 'debug_event',
      runtimeId: context.getRuntimeId(),
      status: 'info',
      reason: 'FAUCET_ERC20_REQUEST',
      details: {
        requestId: parsed.request.requestId,
        userAddress: parsed.request.userAddress,
        tokenSymbol: parsed.request.tokenSymbol,
        amount: parsed.request.amount,
      },
    });
    return await (adapter.mode === 'browservm'
      ? handleBrowserVmErc20Faucet(context, adapter, parsed.request)
      : transferErc20AndGas(context, adapter, parsed.tokens, parsed.request));
  } catch (error) {
    const known = faucetKnownFailureResponse(context, error);
    if (known) return known;
    const message = error instanceof Error ? error.message : String(error);
    externalWalletLog.error('faucet.erc20.failed', { error: message });
    context.emitDebugEvent({
      event: 'error',
      runtimeId: context.getRuntimeId(),
      status: 'failed',
      reason: 'FAUCET_ERC20_FAILED',
      details: { error: message },
    });
    return createJsonResponse(context.jsonHeaders, { error: message }, 500);
  }
};

export const handleGasFaucet = async (context: ExternalWalletApiContext, request: Request): Promise<Response> => {
  try {
    const { userAddress, amount, jurisdiction } = await readGasFaucetBody(request);
    const adapter = context.getJAdapter(undefined, jurisdiction);
    if (!adapter) {
      return createJsonResponse(context.jsonHeaders, { error: 'J-adapter not initialized' }, 503);
    }
    if (!ethers.isAddress(userAddress)) {
      return createJsonResponse(context.jsonHeaders, { error: 'Invalid userAddress' }, 400);
    }
    const requestId = crypto.randomUUID();
    const requestedAmount = amount === undefined ? null : requireFaucetAmountUnits(amount, 18);
    const gasBudget = await faucetGasBudget(adapter);
    const topupAmount = requestedAmount ?? gasBudget.grant;
    return await withFaucetWalletLock(context, adapter, async () => {
      const wallet = await requireFaucetWalletBalances(context, adapter, [], {
        requiredEth: topupAmount + gasBudget.reserve,
      });
      const tx = await wallet.sendTransaction({ to: userAddress, value: topupAmount });
      // An unbounded wait held the per-wallet lock forever on a dropped tx.
      await waitForFaucetTx(tx, 'gas-faucet-transfer', { requestId, userAddress });
      return createJsonResponse(context.jsonHeaders, {
        success: true,
        type: 'gas',
        amount: ethers.formatEther(topupAmount),
        userAddress,
        txHash: tx.hash,
        requestId,
      });
    });
  } catch (error) {
    const known = faucetKnownFailureResponse(context, error);
    if (known) return known;
    const message = error instanceof Error ? error.message : String(error);
    externalWalletLog.error('faucet.gas.failed', { error: message });
    return createJsonResponse(context.jsonHeaders, { error: message }, 500);
  }
};
