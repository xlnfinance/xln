import { getAddress, hexlify, toQuantity, toUtf8Bytes, TypedDataEncoder } from 'ethers';
import { getCanonicalAccountKey } from '../../core/protocol/dispute/proof-builder';
import { safeStringify } from '../../core/protocol/serialization';
import type { Binding, SigningRequest } from './hosted';

export type MetaMaskProvider = {
  isMetaMask?: boolean;
  providers?: MetaMaskProvider[];
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
};

export type Wallet = { provider: MetaMaskProvider; address: string };
export type WalletTransaction = {
  from: string;
  to: string;
  data: string;
  nonce: string;
  value: string;
  chainId: string;
  gas?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
};
type Announcement = CustomEvent<{ info: { rdns: string }; provider: MetaMaskProvider }>;
type WindowWithWallet = Window & { ethereum?: MetaMaskProvider };

// Register before mounting so MetaMask can announce whether it was injected
// before or after the bundle runs.
let announced: MetaMaskProvider | undefined;
window.addEventListener('eip6963:announceProvider', event => {
  const { info, provider } = (event as Announcement).detail;
  if (info.rdns === 'io.metamask') announced = provider;
});

function metaMaskProvider(): MetaMaskProvider | undefined {
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  const ethereum = (window as WindowWithWallet).ethereum;
  return announced ?? (ethereum?.providers ?? [ethereum]).find(candidate => candidate?.isMetaMask);
}

export async function connectMetaMask(): Promise<Wallet> {
  const provider = metaMaskProvider();
  if (!provider) throw new Error('Open this page in a browser with MetaMask installed.');
  const accounts = await provider.request({ method: 'eth_requestAccounts' });
  if (!Array.isArray(accounts) || typeof accounts[0] !== 'string') throw new Error('Select an account in MetaMask.');
  return { provider, address: getAddress(accounts[0]).toLowerCase() };
}

export async function restoreMetaMask(address: string): Promise<Wallet | null> {
  const provider = metaMaskProvider();
  if (!provider) return null;
  const accounts = await provider.request({ method: 'eth_accounts' });
  if (!Array.isArray(accounts) || typeof accounts[0] !== 'string' || accounts[0].toLowerCase() !== address) return null;
  return { provider, address };
}

export async function checkWallet(wallet: Wallet, chainId: number): Promise<void> {
  const accounts = await wallet.provider.request({ method: 'eth_accounts' });
  const chain = await wallet.provider.request({ method: 'eth_chainId' });
  if (!Array.isArray(accounts) || accounts[0]?.toLowerCase() !== wallet.address) {
    throw new Error('Select the connected account in MetaMask or reconnect.');
  }
  if (typeof chain !== 'string' || Number(chain) !== chainId) throw new Error(`Select chain ${chainId} in MetaMask.`);
}

async function requestSignature(wallet: Wallet, method: string, params: string[]): Promise<string> {
  const result = await wallet.provider.request({ method, params });
  if (typeof result !== 'string' || !/^0x[0-9a-f]{130}$/i.test(result)) throw new Error('Invalid MetaMask signature.');
  return result;
}

export async function signLogin(wallet: Wallet, chainId: number, message: string): Promise<string> {
  await checkWallet(wallet, chainId);
  return requestSignature(wallet, 'personal_sign', [hexlify(toUtf8Bytes(message)), wallet.address]);
}

export async function connectedChain(wallet: Wallet): Promise<number> {
  const chain = await wallet.provider.request({ method: 'eth_chainId' });
  const chainId = typeof chain === 'string' ? Number(chain) : 0;
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new Error('Invalid MetaMask network.');
  return chainId;
}

export async function switchChain(wallet: Wallet, chainId: number): Promise<void> {
  if ((await connectedChain(wallet)) === chainId) return;
  await wallet.provider.request({
    method: 'wallet_switchEthereumChain',
    params: [{ chainId: toQuantity(chainId) }],
  });
  await checkWallet(wallet, chainId);
}

export async function sendTransaction(wallet: Wallet, binding: Binding, tx: WalletTransaction): Promise<string> {
  if (
    tx.from.toLowerCase() !== wallet.address ||
    BigInt(tx.chainId) !== BigInt(binding.chainId) ||
    tx.value !== '0x0' ||
    !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(tx.nonce)
  ) {
    throw new Error('The hosted transaction belongs to a different wallet, chain or nonce.');
  }
  await checkWallet(wallet, binding.chainId);
  const hash = await wallet.provider.request({ method: 'eth_sendTransaction', params: [tx] });
  if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid MetaMask transaction hash.');
  return hash;
}

export function verifyTypedRequest(binding: Binding, request: SigningRequest, counterpartyId?: string): void {
  const {
    domain,
    types: { EIP712Domain: _domain, ...types },
    primaryType,
    message,
  } = request.typedData;
  const expectedAccountKey =
    counterpartyId && getCanonicalAccountKey({ leftEntity: binding.entityId, rightEntity: counterpartyId });
  const isJourney = primaryType === 'HostedJourney';
  const matchesEntity =
    primaryType === 'AccountDisputeProof'
      ? expectedAccountKey && message.accountKey === expectedAccountKey
      : (isJourney ? message.sourceEntity : message.entityId) === binding.entityId;
  if (
    domain.name !== (isJourney ? 'XLN Hosted Journey' : 'XLN') ||
    domain.version !== '1' ||
    !matchesEntity ||
    TypedDataEncoder.from(types).primaryType !== primaryType ||
    TypedDataEncoder.hash(domain, types, message) !== request.digest
  )
    throw new Error('The hosted signing payload does not match the request.');
  if (
    !['EntityFrameCertificate', 'EntityCommand', 'EntityProfileCertificate', 'EntityRuntimeRoute'].includes(
      primaryType,
    ) &&
    (Number(domain.chainId) !== binding.chainId ||
      domain.verifyingContract?.toLowerCase() !== binding.depositoryAddress.toLowerCase())
  ) {
    throw new Error('The signing request belongs to a different stack.');
  }
}

export async function signTyped(
  wallet: Wallet,
  binding: Binding,
  request: SigningRequest,
  counterpartyId?: string,
  beforePrompt?: () => void,
): Promise<string> {
  verifyTypedRequest(binding, request, counterpartyId);
  await checkWallet(wallet, binding.chainId);
  beforePrompt?.();
  return requestSignature(wallet, 'eth_signTypedData_v4', [wallet.address, safeStringify(request.typedData)]);
}
