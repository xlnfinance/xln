import { getAddress } from 'ethers';
import type { RuntimeInput } from '@xln/core/node/api/public/runtime-module';
import { siteOrigin, XLN_MOBILE_ORIGIN } from '@xln/core/support/site-origin';
import { getDesktopBridge } from './desktop';
import { XLNC_CHAIN_ID, XLNC_MAINNET_CHAIN_ID, isXlncLocalRpc } from '@xln/core/jurisdiction/adapter/chain-ids';
import { requireXlncRpc, xlncWalletRpc } from '@xln/core/jurisdiction/adapter/kernel/xlnc-rpc';

export const CONTRACT_FIELDS = ['depository', 'entityRegistry', 'account', 'clauseEvaluator'] as const;
export type NetworkDraft = {
  name: string;
  rpc: string;
  chainId: string;
  ticker: string;
  blockTimeMs: string;
  deploymentBlock: string;
  contracts: Record<(typeof CONTRACT_FIELDS)[number], string>;
};

const positiveInteger = (value: string, label: string): number => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${label} must be a positive integer`);
  return parsed;
};

function networkFields(draft: NetworkDraft) {
  const name = draft.name.trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error('Use a network name with lowercase letters, numbers and hyphens');
  const ticker = draft.ticker.trim().toUpperCase();
  if (!/^[A-Z0-9]{1,12}$/.test(ticker)) throw new Error('Enter the network currency ticker');
  const contracts = { ...draft.contracts };
  for (const key of CONTRACT_FIELDS) {
    contracts[key] = getAddress(contracts[key].trim());
    if (/^0x0{40}$/i.test(contracts[key])) throw new Error(`${key} cannot be the zero address`);
  }
  return {
    name, ticker, contracts,
    chainId: positiveInteger(draft.chainId, 'Chain id'),
    blockTimeMs: positiveInteger(draft.blockTimeMs, 'Block time'),
    entityRegistryDeploymentBlock: positiveInteger(draft.deploymentBlock, 'Deployment block'),
  };
}

export function networkInput(draft: NetworkDraft): RuntimeInput {
  const rpc = new URL(draft.rpc.trim());
  if (!['http:', 'https:'].includes(rpc.protocol) || rpc.username || rpc.password) throw new Error('Use an HTTP(S) RPC URL without embedded credentials');
  const fields = networkFields(draft);
  if (fields.chainId === XLNC_CHAIN_ID && !isXlncLocalRpc(draft.rpc.trim())) throw new Error('XLNC_LOCAL_FULL_NODE_REQUIRED');
  if (fields.chainId === XLNC_MAINNET_CHAIN_ID) requireXlncRpc(draft.rpc.trim(), xlncWalletRpc());
  return {
    runtimeTxs: [{ type: 'importJ', data: { ...fields, rpcs: [rpc.href] } }],
    entityInputs: [],
  };
}

const LINK_FIELDS = ['network', 'chainId', 'ticker', 'blockTimeMs', 'deploymentBlock', ...CONTRACT_FIELDS] as const;
const MAX_NETWORK_FRAGMENT = 2048;

/** No DNS requests. Accept only HTTPS domain names and simple RPC paths, never arbitrary provider key paths. */
function sharedRpc(value: string): string {
  const rpc = value.trim();
  const message = 'Use a public HTTPS RPC without keys or share the network without its RPC.';
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?(?:\/(?:rpc[0-9]*\/?)?)?$/i.test(rpc)) throw new Error(message);
  const { hostname } = new URL(rpc);
  const labels = hostname.split('.');
  if (hostname.length > 253 || labels.length < 2 || !/^[a-z]{2,63}$/.test(labels.at(-1) ?? '') ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /\.(?:local|localhost|localdomain|internal|intranet|lan|home|corp|private|arpa|onion|invalid)$/.test(hostname)) {
    throw new Error(message);
  }
  return rpc;
}

/** A browser shares its own mount point. A packaged wallet shares its site's hosted UI. */
export function walletShareBase(
  servedAt = new URL(import.meta.env.BASE_URL, window.location.href).href,
  desktopSite = getDesktopBridge()?.stackOrigin,
  site = siteOrigin(),
): string {
  const served = new URL(servedAt);
  if (!desktopSite && served.origin !== XLN_MOBILE_ORIGIN && served.hostname !== 'tauri.localhost' &&
      (served.protocol === 'http:' || served.protocol === 'https:')) {
    return served.origin + served.pathname;
  }
  const upstream = desktopSite ?? site;
  if (URL.canParse(upstream)) {
    const base = new URL(upstream);
    if (base.protocol === 'https:' && !/(^|\.)localhost$|^127\.|^\[::1\]$/.test(base.hostname)) {
      return base.origin + '/ui/';
    }
  }
  return 'https://xln.finance/ui/';
}

/** appUrl is the absolute React basename returned by walletShareBase. */
export function shareNetworkLink(draft: NetworkDraft, appUrl: string, includeRpc = false): string {
  const url = new URL(appUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid wallet URL');
  const rpc = includeRpc ? sharedRpc(draft.rpc) : '';
  const fields = networkFields(draft);
  const params = new URLSearchParams({
    network: fields.name,
    chainId: String(fields.chainId),
    ticker: fields.ticker,
    blockTimeMs: String(fields.blockTimeMs),
    deploymentBlock: String(fields.entityRegistryDeploymentBlock),
  });
  for (const key of CONTRACT_FIELDS) params.set(key, draft.contracts[key].trim());
  if (rpc) params.set('rpc', rpc);
  url.pathname = url.pathname.replace(/\/+$/, '') + '/jurisdictions';
  url.search = '';
  url.hash = params.toString();
  if (url.hash.length > MAX_NETWORK_FRAGMENT) throw new Error('Network link is too long');
  return url.href;
}

/** Unrelated fragments belong to other screens. An incomplete proposal must never fill in just part of the form. */
export function readNetworkLink(hash: string): NetworkDraft | null {
  if (!/^#network(?:[=&?]|$)/.test(hash)) return null;
  if (hash.length > MAX_NETWORK_FRAGMENT || !hash.startsWith('#network=') || /&&|&$/.test(hash)) {
    throw new Error('Invalid network link');
  }
  const params = new URLSearchParams(hash.slice(1));
  const fields = params.has('rpc') ? [...LINK_FIELDS, 'rpc'] : LINK_FIELDS;
  if (params.size !== fields.length || fields.some(key => params.getAll(key).length !== 1)) {
    throw new Error('Missing, repeated or unknown network fields');
  }
  const read = (key: typeof LINK_FIELDS[number]): string => params.get(key)?.trim() ?? '';
  const draft: NetworkDraft = {
    name: read('network'),
    rpc: params.has('rpc') ? sharedRpc(params.get('rpc') ?? '') : '',
    chainId: read('chainId'),
    ticker: read('ticker'),
    blockTimeMs: read('blockTimeMs'),
    deploymentBlock: read('deploymentBlock'),
    contracts: {
      depository: read('depository'), entityRegistry: read('entityRegistry'),
      account: read('account'), clauseEvaluator: read('clauseEvaluator'),
    },
  };
  if (![draft.chainId, draft.blockTimeMs, draft.deploymentBlock].every(value => /^[1-9]\d*$/.test(value))) {
    throw new Error('Network numbers must be positive decimal integers');
  }
  networkFields(draft);
  return draft;
}
