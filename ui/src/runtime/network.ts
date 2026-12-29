import { getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { sendRuntimeInput } from './commands';
import { JsonRpcProvider } from 'ethers';
import { XLNC_MAINNET_CHAIN_ID } from '@xln/core/jurisdiction/adapter/chain-ids';
import { requireXlncObserverReady } from '@xln/core/jurisdiction/adapter/kernel/xlnc-rpc';
import { getEmbeddedEnv, requireAdapter } from './adapter';
import { getXLN } from './xln-loader';
import { loadStackJurisdictions, resumeWalletChainCatchup } from './hosted';
import { resolveSiteBase } from './http';
import { useApp } from './store';
import { waitFor } from './tx';
import { CONTRACT_FIELDS, networkInput, type NetworkDraft } from './network-input';
export { CONTRACT_FIELDS, type NetworkDraft } from './network-input';

/** The menu and the wallet use the catalog name verbatim. An invitation carries a lowercase label. */
async function importName(draft: NetworkDraft): Promise<string> {
  const name = draft.name.trim();
  const catalog = [...useApp.getState().networks.values()];
  const chainId = Number(draft.chainId);
  const reserved = catalog.find(row => row.name.trim().toLowerCase() === name);
  if (catalog.some(row => row.open && row.chainId === chainId)) {
    const active = await loadStackJurisdictions(resolveSiteBase());
    const sameAddress = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();
    const matches = active.filter(row => row.chainId === chainId &&
      sameAddress(row.contracts.depository, draft.contracts.depository));
    const [listed] = matches;
    if (listed) {
      if (matches.length !== 1 || listed.entityRegistryDeploymentBlock !== Number(draft.deploymentBlock) ||
          !CONTRACT_FIELDS.every(key => sameAddress(listed.contracts[key], draft.contracts[key]))) {
        throw new Error('The deployment block or contracts do not match the catalog. Check the invitation.');
      }
      if (!reserved || reserved.name === listed.name) return listed.name;
    }
  }
  if (reserved) throw new Error('This name belongs to another network in the catalog. Choose a different name.');
  if (chainId === XLNC_MAINNET_CHAIN_ID) throw new Error('XLNC must match an active deployment in the catalog.');
  return name;
}

/** Connect existing contracts only; this form never deploys or silently replaces a network. */
export async function connectNetwork(draft: NetworkDraft, signal: AbortSignal): Promise<void> {
  const env = getEmbeddedEnv();
  if (!env) throw new Error('Network configuration requires a wallet running on this device');
  const expectedAdapter = requireAdapter();
  const vaultId = useApp.getState().activeVaultId;
  const assertSession = () => {
    signal.throwIfAborted();
    if (getEmbeddedEnv() !== env || useApp.getState().activeVaultId !== vaultId) throw new Error('RUNTIME_SESSION_CHANGED');
  };
  assertSession();
  const input = networkInput(draft);
  const tx = input.runtimeTxs[0];
  if (tx?.type !== 'importJ') throw new Error('Expected a network import');
  const name = await importName(draft);
  if (tx.data.chainId === XLNC_MAINNET_CHAIN_ID) await requireXlncObserverReady();
  assertSession();
  tx.data.name = name;
  // One chain + Depository is one watcher identity; a second import of it is refused here, before
  // the runtime ever sees a conflicting jurisdiction.
  const depository = draft.contracts.depository.trim().toLowerCase();
  for (const [existingName, replica] of env.state.jReplicas.entries()) {
    if (existingName.toLowerCase() === name.toLowerCase()) throw new Error(`Network ${existingName} already exists`);
    if (
      Number(replica.chainId) === Number(draft.chainId) &&
      String(replica.contracts?.depository ?? '').toLowerCase() === depository
    ) {
      throw new Error(`This network is already connected as ${existingName}`);
    }
  }
  const provider = new JsonRpcProvider(draft.rpc.trim(), undefined, { batchMaxCount: 1 });
  try {
    const network = await provider.getNetwork();
    if (network.chainId !== BigInt(draft.chainId))
      throw new Error('RPC chain id does not match the configured network');
    for (const key of CONTRACT_FIELDS) {
      assertSession();
      if ((await provider.getCode(draft.contracts[key].trim())) === '0x')
        throw new Error(`No deployed contract at ${key}`);
    }
  } finally {
    provider.destroy();
  }
  assertSession();
  await sendRuntimeInput(input, { expectedAdapter });
  await waitFor(() => {
    assertSession();
    return env.state.jReplicas.has(name);
  }, `Connect ${name}`);
  assertSession();
  const app = useApp.getState();
  if (vaultId && !app.networks.has(name)) {
    const stack = getJurisdictionIdentityRef(tx.data);
    if (!stack || getJurisdictionIdentityRef(env.state.jReplicas.get(name)) !== stack) throw new Error('Imported deployment does not match the request');
    try {
      app.rememberNetworkTicker(vaultId, stack, tx.data.ticker);
    } catch (error) {
      app.toast(`Connected ${name}, but could not save its currency on this device. ${String(error)}`, 'danger');
    }
  }
}

/**
 * Reach an existing network through an RPC the owner chooses, e.g. when the RPC
 * its Hub published is down. Chain id and contracts stay those already signed
 * into this wallet; the runtime refuses an endpoint that does not serve them.
 */
export async function replaceNetworkRpc(name: string, rpc: string): Promise<void> {
  const env = getEmbeddedEnv();
  if (!env) throw new Error('Network configuration requires a wallet running on this device');
  await (await getXLN()).replaceJurisdictionRpc(env, name, rpc.trim(), { owns: () => getEmbeddedEnv() === env });
  if (getEmbeddedEnv() === env) void resumeWalletChainCatchup(env);
}
