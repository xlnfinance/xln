import { readBoundTronBlockHeader } from './tron-authority';
import { ethers } from 'ethers';
import type { TronWeb, Types } from 'tronweb';
import { safeStringify } from '../../../protocol/serialization';
import { broadcastTronTransaction, encodeSignedTronTransaction } from './tron-broadcast';
import { TRON_MAX_FEE_LIMIT_SUN } from '../../../protocol/wire/tron-transaction';

type TronWebConstructor = typeof import('tronweb')['TronWeb'];
type TronTransferTransaction = Awaited<
  ReturnType<TronWeb['transactionBuilder']['sendTrx']>
>;
type TronTriggerResult = Awaited<
  ReturnType<TronWeb['transactionBuilder']['triggerSmartContract']>
>;
type TronContractTransaction = NonNullable<TronTriggerResult['transaction']>;

const DEFAULT_TRON_BROADCAST_POLL_MS = 250;
const DEFAULT_TRON_BROADCAST_VISIBILITY_MS = 30_000;

const resolveFullHost = (rpcUrl: string, explicit?: string): string =>
  String(explicit || rpcUrl).replace(/\/jsonrpc\/?$/i, '').replace(/\/$/, '');

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const transactionError = (prefix: string, value: unknown): Error =>
  new Error(`${prefix}:${typeof value === 'string' ? value : safeStringify(value)}`);

export class TronSigner extends ethers.AbstractSigner<ethers.JsonRpcProvider> {
  readonly #privateKey: string;
  readonly #wallet: ethers.Wallet;
  readonly #tronWeb: TronWeb;
  readonly #TronWeb: TronWebConstructor;
  readonly #maxFeeLimit: number;
  readonly #owner: string;
  readonly #rpcUrl: string;
  readonly #fullHost: string | undefined;
  readonly #solidityHost: string | undefined;
  readonly #apiKey: string | undefined;
  #energyFee: Promise<number> | undefined;

  constructor(params: {
    provider: ethers.JsonRpcProvider;
    privateKey: string;
    rpcUrl: string;
    fullHost?: string | undefined;
    solidityHost?: string | undefined;
    apiKey?: string | undefined;
  }, TronWeb: TronWebConstructor) {
    super(params.provider);
    this.#TronWeb = TronWeb;
    this.#privateKey = params.privateKey.replace(/^0x/, '');
    this.#rpcUrl = params.rpcUrl;
    this.#fullHost = params.fullHost;
    this.#solidityHost = params.solidityHost;
    this.#apiKey = params.apiKey;
    this.#wallet = new ethers.Wallet(`0x${this.#privateKey}`);
    this.#maxFeeLimit = Number(process.env['TRON_FEE_LIMIT'] || TRON_MAX_FEE_LIMIT_SUN);
    // Above the decoder's hard cap every signed wire would be refused at
    // preparation and the Runtime halted for an operator.
    if (!Number.isSafeInteger(this.#maxFeeLimit) || this.#maxFeeLimit <= 0 || this.#maxFeeLimit > TRON_MAX_FEE_LIMIT_SUN) {
      throw new Error(`TRON_FEE_LIMIT_INVALID:${String(this.#maxFeeLimit)}:max=${TRON_MAX_FEE_LIMIT_SUN}`);
    }
    this.#tronWeb = new this.#TronWeb({
      fullHost: resolveFullHost(params.rpcUrl, params.fullHost),
      ...(params.solidityHost ? { solidityNode: params.solidityHost } : {}),
      privateKey: this.#privateKey,
      ...(params.apiKey ? { headers: { 'TRON-PRO-API-KEY': params.apiKey } } : {}),
    });
    const owner = this.#tronWeb.defaultAddress.base58;
    if (!owner) throw new Error('TRON_SIGNER_ADDRESS_MISSING');
    this.#owner = owner;
    const tronEvmAddress = `0x${this.#tronWeb.address.toHex(this.#owner).slice(2)}`.toLowerCase();
    if (tronEvmAddress !== this.#wallet.address.toLowerCase()) {
      throw new Error(`TRON_SIGNER_ADDRESS_MISMATCH:ethers=${this.#wallet.address}:tron=${tronEvmAddress}`);
    }
  }

  override getAddress(): Promise<string> {
    return Promise.resolve(this.#wallet.address);
  }

  override connect(provider: null | ethers.Provider): TronSigner {
    if (!(provider instanceof ethers.JsonRpcProvider)) throw new Error('TRON_JSON_RPC_PROVIDER_REQUIRED');
    return new TronSigner({
      provider,
      privateKey: this.#privateKey,
      rpcUrl: this.#rpcUrl,
      fullHost: this.#fullHost,
      solidityHost: this.#solidityHost,
      apiKey: this.#apiKey,
    }, this.#TronWeb);
  }

  forPrivateKey(privateKey: string): TronSigner {
    return new TronSigner({
      provider: this.provider,
      privateKey,
      rpcUrl: this.#rpcUrl,
      fullHost: this.#fullHost,
      solidityHost: this.#solidityHost,
      apiKey: this.#apiKey,
    }, this.#TronWeb);
  }

  override async signTransaction(tx: ethers.TransactionRequest): Promise<string> {
    const signed = await this.#buildSignedTransaction(tx);
    return `0x${encodeSignedTronTransaction(this.#tronWeb, signed)}`;
  }

  override signMessage(message: string | Uint8Array): Promise<string> {
    return this.#wallet.signMessage(message);
  }

  override signTypedData(
    domain: ethers.TypedDataDomain,
    types: Record<string, Array<ethers.TypedDataField>>,
    value: Record<string, unknown>,
  ): Promise<string> {
    return this.#wallet.signTypedData(domain, types, value);
  }

  async #resolveCall(tx: ethers.TransactionRequest): Promise<{
    to: string;
    data: string;
    callValue: number;
  }> {
    if (tx.to == null) throw new Error('TRON_CONTRACT_CREATION_USES_DEPLOY_MATRIX');
    const to = await ethers.resolveAddress(tx.to, this.provider);
    const data = String(await tx.data || '0x');
    if (!ethers.isHexString(data)) throw new Error('TRON_CALLDATA_INVALID');
    const value = BigInt(await tx.value || 0n);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`TRON_CALL_VALUE_UNSAFE:${value}`);
    const tronHex = `41${to.slice(2)}`;
    return {
      to: this.#tronWeb.address.fromHex(tronHex),
      data,
      callValue: Number(value),
    };
  }

  override async call(tx: ethers.TransactionRequest): Promise<string> {
    const call = await this.#resolveCall(tx);
    const result = await this.#tronWeb.transactionBuilder.triggerConstantContract(
      call.to,
      '',
      { input: call.data.slice(2), callValue: call.callValue },
      [],
      this.#owner,
    );
    if (!result?.result?.result || !Array.isArray(result.constant_result)) {
      throw transactionError('TRON_CONSTANT_CALL_FAILED', result);
    }
    return `0x${result.constant_result[0] || ''}`;
  }

  override async estimateGas(tx: ethers.TransactionRequest): Promise<bigint> {
    const call = await this.#resolveCall(tx);
    const result = await this.#tronWeb.transactionBuilder.estimateEnergy(
      call.to,
      '',
      { input: call.data.slice(2), callValue: call.callValue },
      [],
      this.#owner,
    );
    const energy = Number(result?.energy_required);
    if (!result?.result?.result || !Number.isSafeInteger(energy) || energy <= 0) {
      throw transactionError('TRON_ESTIMATE_ENERGY_FAILED', result);
    }
    return BigInt(energy);
  }

  async #readEnergyFee(): Promise<number> {
    const pending = (this.#energyFee ??= this.#tronWeb.trx.getChainParameters().then((parameters) => {
      const fee = Number(parameters.find((parameter) => parameter.key === 'getEnergyFee')?.value);
      if (!Number.isSafeInteger(fee) || fee <= 0) throw new Error(`TRON_ENERGY_FEE_INVALID:${String(fee)}`);
      return fee;
    }));
    try {
      return await pending;
    } finally {
      // Coalesce only concurrent in-flight reads; release afterwards so TRON
      // governance fee changes and transient RPC errors never stick.
      if (this.#energyFee === pending) this.#energyFee = undefined;
    }
  }

  async #readBroadcastTransaction(hash: string): Promise<ethers.TransactionResponse> {
    const deadline = Date.now() + DEFAULT_TRON_BROADCAST_VISIBILITY_MS;
    while (Date.now() < deadline) {
      // Stock java-tron exposes pending numeric fields as "0x", which ethers
      // correctly rejects. Observe native inclusion before decoding its genuine
      // mined response; do not fabricate block/fee fields or forgive BAD_DATA.
      const receipt = await this.#tronWeb.trx.getUnconfirmedTransactionInfo(hash.slice(2));
      if (Object.keys(receipt).length > 0) {
        if (receipt.id !== hash.slice(2) || !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 1) {
          throw transactionError('TRON_INCLUDED_TRANSACTION_INVALID', receipt);
        }
        const response = await this.provider.getTransaction(hash);
        if (
          response &&
          response.isMined() &&
          response.hash.toLowerCase() === hash.toLowerCase() &&
          response.blockNumber === receipt.blockNumber
        ) {
          return response;
        }
      }
      await wait(DEFAULT_TRON_BROADCAST_POLL_MS);
    }
    throw new Error(`TRON_TRANSACTION_RESPONSE_TIMEOUT:${hash}:${DEFAULT_TRON_BROADCAST_VISIBILITY_MS}`);
  }

  async #buildSignedTransaction(tx: ethers.TransactionRequest): Promise<Types.SignedTransaction> {
    const call = await this.#resolveCall(tx);
    const blockHeader = await readBoundTronBlockHeader(this.#tronWeb, this.provider);
    let unsigned: TronTransferTransaction | TronContractTransaction;
    if (call.data === '0x') {
      // Native TRX transfers consume bandwidth, not smart-contract Energy.
      // Estimating Energy here misclassifies a fresh recipient as a missing
      // contract and prevents the transfer that would activate the account.
      unsigned = await this.#tronWeb.transactionBuilder.sendTrx(call.to, call.callValue, this.#owner, { blockHeader });
    } else {
      const requestedEnergy = BigInt(await tx.gasLimit || await this.estimateGas(tx));
      const energyFee = await this.#readEnergyFee();
      const estimatedFeeLimit = requestedEnergy * BigInt(energyFee);
      if (estimatedFeeLimit > BigInt(this.#maxFeeLimit)) {
        throw new Error(
          `TRON_TRANSACTION_FEE_LIMIT_EXCEEDED:required=${estimatedFeeLimit}:maximum=${this.#maxFeeLimit}`,
        );
      }
      const feeLimit = Number(estimatedFeeLimit);
      if (!Number.isSafeInteger(feeLimit) || feeLimit <= 0) {
        throw new Error(`TRON_TRANSACTION_FEE_LIMIT_INVALID:${String(feeLimit)}`);
      }
      unsigned = await this.#tronWeb.transactionBuilder.triggerSmartContract(
          call.to,
          '',
          { input: call.data.slice(2), callValue: call.callValue, feeLimit, txLocal: true, blockHeader },
          [],
          this.#owner,
        ).then((triggered) => {
          if (!triggered?.result?.result || !triggered.transaction) {
            throw transactionError('TRON_TRIGGER_FAILED', triggered);
          }
          return triggered.transaction;
        });
    }
    const signed = await this.#tronWeb.trx.sign(unsigned, this.#privateKey);
    if (!signed?.signature?.length) throw new Error('TRON_TRANSACTION_SIGNATURE_MISSING');
    return signed;
  }

  override async sendTransaction(tx: ethers.TransactionRequest): Promise<ethers.TransactionResponse> {
    const signed = await this.#buildSignedTransaction(tx);
    const broadcast = await broadcastTronTransaction(this.#tronWeb, signed);
    if (!broadcast?.result) throw transactionError('TRON_BROADCAST_FAILED', broadcast);
    const hash = `0x${String(signed.txID).replace(/^0x/, '')}`;
    // Return the provider's genuine response. Fabricating an Ethereum-shaped
    // object here used to hide missing nonce/fee/block fields behind a cast and
    // made downstream receipt semantics depend on an incomplete fiction.
    return this.#readBroadcastTransaction(hash);
  }
}

export const createTronSigner = async (
  params: ConstructorParameters<typeof TronSigner>[0],
): Promise<TronSigner> => {
  // One standards-based dynamic import works in Bun and browser bundles.
  // Loading through Node's `createRequire` made the otherwise browser-safe
  // adapter graph depend on `node:module`, even when TRON was never selected.
  const { TronWeb } = await import('tronweb');
  return new TronSigner(params, TronWeb);
};
