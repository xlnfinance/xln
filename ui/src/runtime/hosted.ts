import { HubListUnavailable, loadHubDirectory, type HubDirectoryEntry } from '@xln/frontend/lib/utils/onboarding/hub-directory';
import { forgetPaymentTerminalCursor } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { siteOrigin } from '@xln/core/support/site-origin';
import { sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { assertDemoNetwork, newTestWalletPhrase } from '@xln/frontend/lib/config/demo-accounts';
import { hasPasswordVault } from '@xln/frontend/lib/security/passwordVault';
import { protectVaultSecrets, type ProtectedVaultSecrets } from '@xln/frontend/lib/security/vaultProtection';
import { DEV_CHAIN_IDS } from '@xln/core/jurisdiction/adapter/chain-ids';
import { withTowerDeadline } from '@xln/core/node/storage/recovery/discovery/tower-http';
import { runtimeIdForSeed } from './keys';
import { prepareAccountRoutes } from './account-routes';
import {
  assertNodeFollowsChain,
  assertSessionOwned,
  claimChainCatchupOwnership,
  CHAIN_CATCHUP_POLL_MS,
  createChainCatchupProbe,
  isChainCatchupCancelled,
  networksToOpen,
  openEachNetwork,
} from './chain-catchup';
import { DEFAULT_MAX_REBALANCE_FEE_BPS, USD_CREDIT_MINOR_DECIMALS } from '@xln/core/account/credit-policy/types';
import { wholeUsdToAnchoredAmount, type AnchoredToken } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { moneyAsset } from './money-asset';
import { collateralPolicyAmounts } from './financial/collateral-policy';
import { openingCreditUsd, startsEmpty, suggestedNetworks, type WalletSetup } from './wallet-setup';
import { decodeNetworkCatalog, publishedRpc } from './network-catalog';
import { sendRuntimeInput } from './commands';
import { getXLN, peekXLN } from './xln-loader';
import { forgetBackups } from './backup-records';
import { fromEndedTestnet } from './recovery';
import { finalizeHostedBoot, rollbackFailedBoot } from './boot-transaction';
import type { RuntimeRecoveryCandidate } from './restore';
import { connectEmbedded, getEmbeddedEnv, lockEmbeddedRuntime, requireAdapter } from './adapter';
import { firstTestnetOpenKey } from '../../../frontend/src/lib/utils/control/resetBrowserData';
import { reconcileRetiredTestnetPayload, type RetiredTestnetPreflight, type TestnetRestart } from './retired-testnet-reset';
import { readJson } from './http';
import { withPerfWatchdog } from './perf-watchdog';
import { getDesktopBridge } from './desktop';
import { waitFor } from './tx';
import { knownHubRole } from './financial/roles';
import { buildVerifiedHubOpeningTxs } from './financial/hub-opening';
import { entityTxOpensAccount } from './financial/open-account-match';
import type { EntityTx, RuntimeAdapterEntitySummary, RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import { defaultAccountDisputeConfig } from '@xln/core/account/config/dispute-config';
import { deriveJurisdictionSignerIndex } from '@xln/core/jurisdiction/machine/config/signer-derivation';
import { clearVaultSignedOut, isVaultSignedOut, useApp, type VaultKind, type VaultMeta } from './store';

/**
 * The stack this page is served from. Identical resolution to the SvelteKit
 * wallet (`vault-bootstrap.ts` + `vaultStore.restore`): `/api/jurisdictions`
 * names the chains and their contracts, `/api/hubs` names the hubs, `/relay`
 * is the socket. Locally that is the `bun run dev` orchestrator, in production
 * xln.finance; a static host without an API leaves only the offline sandbox.
 */
export type StackJurisdiction = {
  key: string;
  name: string;
  chainId: number;
  /** Ticker of the network, from its configuration. */
  currency: string;
  rpcUrl: string;
  blockTimeMs: number;
  entityRegistryDeploymentBlock: number;
  contracts: { account: string; depository: string; entityRegistry: string; clauseEvaluator: string };
};
export type StackHub = HubDirectoryEntry;
/** `jurisdiction` is the primary (the entity's home chain); `jurisdictions` lists every active chain, primary first. */
export type Stack = {
  apiBase: string;
  relayUrl: string;
  jurisdiction: StackJurisdiction;
  jurisdictions: StackJurisdiction[];
  hubs: StackHub[];
  /** Set when the hubs are unknown, which is not the same as none. */
  hubsUnavailable?: true;
  jurisdictionsPayload?: Record<string, unknown>;
  jurisdictionsFetchedAt?: number;
  preflight?: RetiredTestnetPreflight;
};

async function relayConnected(
  xln: Awaited<ReturnType<typeof getXLN>>,
  env: RuntimeReplica,
  owns: () => boolean,
): Promise<boolean> {
  try {
    await waitFor(
      () => {
        assertSessionOwned(owns);
        return Boolean(xln.getP2P(env)?.isConnected?.());
      },
      'relay connection',
      20_000,
    );
    return true;
  } catch (error) {
    if (isChainCatchupCancelled(error) || !owns()) throw error;
    useApp
      .getState()
      .toast('The network relay is not reachable. Reconnect before opening your hub account from Home.', 'danger');
    return false;
  }
}

export function findReplicaState(env: RuntimeReplica, entityId: string) {
  for (const [key, replica] of env.state.eReplicas?.entries?.() ?? []) {
    const keyEntityId = String(key).split(':')[0] ?? '';
    if (keyEntityId.toLowerCase() === entityId.toLowerCase()) return replica;
  }
  return undefined;
}

/** An openAccount for this pair is queued, in the Entity mempool, or in an open frame. */
const openAccountPending = (env: RuntimeReplica, entityId: string, counterpartyId?: string): boolean => {
  const opensPair = (tx: EntityTx): boolean => entityTxOpensAccount(tx, counterpartyId);
  const replica = findReplicaState(env, entityId);
  return (
    (env.runtimeMempool?.entityInputs ?? []).some(
      input => input.entityId.toLowerCase() === entityId.toLowerCase() && (input.entityTxs ?? []).some(opensPair),
    ) ||
    Boolean(replica?.mempool.some(opensPair)) ||
    Boolean(replica?.proposal?.txs.some(opensPair)) ||
    Boolean(replica?.lockedFrame?.txs.some(opensPair))
  );
};

/** One open per pair: a user's open and the automatic first-hub open never both send. */
export const accountOpenedOrPending = (env: RuntimeReplica, entityId: string, counterpartyId: string): boolean =>
  Boolean(findReplicaState(env, entityId)?.state.accounts.get(counterpartyId)) || openAccountPending(env, entityId, counterpartyId);

/** Height zero reserves the pair locally. Only a committed frame proves that the Hub answered. */
export function accountReady(env: RuntimeReplica, entityId: string, counterpartyId: string): boolean {
  return (findReplicaState(env, entityId)?.state.accounts.get(counterpartyId)?.currentHeight ?? 0) > 0;
}

export async function sendEntity(entityId: string, signerId: string, entityTxs: EntityTx[]): Promise<void> {
  await sendRuntimeInput({ runtimeTxs: [], entityInputs: [{ entityId, signerId, entityTxs }] });
}

declare const __XLN_STACK_ORIGIN__: string;
/** Same origin as the API (proxied in dev), except a TLS stack the dev server cannot WebSocket-proxy. */
const socketOrigin = (apiBase: string): string =>
  getDesktopBridge()?.stackOrigin ??
  (typeof __XLN_STACK_ORIGIN__ === 'string' && __XLN_STACK_ORIGIN__.startsWith('https:') ? __XLN_STACK_ORIGIN__ : apiBase);

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** `/rpc` on the API host, or an absolute RPC URL as published. */
export const resolveRpcUrl = (rpc: string, apiBase: string): string =>
  rpc.startsWith('/') ? new URL(rpc, apiBase).toString() : rpc;

export const relayUrlFor = (apiBase: string): string => {
  const url = new URL(apiBase);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/relay';
  url.search = '';
  return url.toString();
};

function pickJurisdictions(payload: Record<string, unknown>, apiBase: string): StackJurisdiction[] {
  const entries = Object.entries(asRecord(payload['jurisdictions']));
  const usable = entries.flatMap(([key, raw]) => {
    const config = asRecord(raw);
    const contracts = asRecord(config['contracts']);
    const rpc = String(config['rpc'] || (Array.isArray(config['rpcs']) ? config['rpcs'][0] : '') || '');
    const status = String(config['status'] || 'active').toLowerCase();
    const deploymentBlock = Number(config['entityRegistryDeploymentBlock']);
    const chainId = config['chainId'];
    if (status !== 'active' || !contracts['depository'] || !contracts['entityRegistry'] || !rpc) return [];
    if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0)
      throw new Error(`JURISDICTION_CHAIN_ID_INVALID:${key}`);
    const currency = config['currency'];
    if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 1) return [];
    if (typeof currency !== 'string' || !currency) throw new Error(`JURISDICTION_CURRENCY_MISSING:${key}`);
    const endpoint = publishedRpc(chainId, rpc, config['status']);
    if (!endpoint) return [];
    return [
      {
        key,
        primary: config['primary'] === true,
        jurisdiction: {
          key,
          name: String(config['name'] || key),
          chainId,
          currency,
          rpcUrl: resolveRpcUrl(endpoint, apiBase),
          blockTimeMs: Math.floor(Number(config['blockTimeMs'] || 10_000)),
          entityRegistryDeploymentBlock: deploymentBlock,
          contracts: {
            account: String(contracts['account'] || ''),
            depository: String(contracts['depository']),
            entityRegistry: String(contracts['entityRegistry']),
            clauseEvaluator: String(contracts['clauseEvaluator'] || ''),
          },
        } satisfies StackJurisdiction,
      },
    ];
  });
  const primary = usable.find(entry => entry.primary) ?? usable[0];
  return primary
    ? [primary.jurisdiction, ...usable.filter(entry => entry !== primary).map(entry => entry.jurisdiction)]
    : [];
}

async function fetchJurisdictions(apiBase: string, signal = AbortSignal.timeout(8_000)): Promise<Record<string, unknown>> {
  const response = await fetch(new URL('/api/jurisdictions', apiBase), { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return readJson(response);
}

const stackJurisdictionsCache = new Map<string, StackJurisdiction[]>();

/** The hosted wallet and invoice reader share the same network catalog. */
export async function loadStackJurisdictions(apiBase: string): Promise<StackJurisdiction[]> {
  const cached = stackJurisdictionsCache.get(apiBase);
  if (cached) return cached;
  const jurisdictions = pickJurisdictions(await fetchJurisdictions(apiBase), apiBase);
  if (jurisdictions.length > 0) stackJurisdictionsCache.set(apiBase, jurisdictions);
  return jurisdictions;
}

/** Null only when discovery succeeds with no active jurisdictions. */
export async function detectStack(apiBase: string = siteOrigin(), restart?: TestnetRestart): Promise<Stack | null> {
  // One deadline for discovery. Overlap hub listing with jurisdiction lookup,
  // cancelling the hub request immediately on any early exit or catalog failure.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new DOMException('Discovery timeout', 'TimeoutError')), 8_000);
  const fetchedAt = Date.now();
  const hubsOutcomePromise = loadHubDirectory(apiBase, controller.signal).then(
    hubs => ({ ok: true as const, hubs }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  try {
    const jurisdictionsPayload = await fetchJurisdictions(apiBase, controller.signal);
    const jurisdictions = pickJurisdictions(jurisdictionsPayload, apiBase);
    const jurisdiction = jurisdictions[0];
    if (!jurisdiction) return null;
    stackJurisdictionsCache.set(apiBase, jurisdictions);
    const networks = decodeNetworkCatalog(jurisdictionsPayload['jurisdictions'], new Set(jurisdictions.map(chain => chain.key)));
    const hubsOutcome = await hubsOutcomePromise;
    let hubs: StackHub[] | null = null;
    if (hubsOutcome.ok) {
      hubs = hubsOutcome.hubs;
    } else if (!(hubsOutcome.error instanceof HubListUnavailable)) {
      throw hubsOutcome.error;
    }
    const preflight = await reconcileRetiredTestnetPayload(jurisdictionsPayload, {
      development: import.meta.env.DEV,
      hostname: new URL(siteOrigin()).hostname,
    }, {}, restart);
    if (apiBase === siteOrigin()) {
      peekXLN()?.seedBrowserJurisdictionsCache?.(jurisdictionsPayload, fetchedAt);
    }
    useApp.setState({ networks });
    return { apiBase, relayUrl: relayUrlFor(socketOrigin(apiBase)), jurisdiction, jurisdictions, jurisdictionsPayload, jurisdictionsFetchedAt: fetchedAt, preflight, hubs: hubs ?? [], ...(hubs ? {} : { hubsUnavailable: true }) };
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

export type HostedVaultOptions = {
  vaultId: string;
  vaultName: string;
  kind: VaultKind;
  brainvault?: NonNullable<VaultMeta['brainvault']>;
  deviceProtection?: ProtectedVaultSecrets;
  selfLabel: string;
  requireExistingLocalState?: boolean;
  recovery?: RuntimeRecoveryCandidate;
  signal?: AbortSignal;
  onStep?: (step: string) => void;
  afterOpen?: (isSessionOwned: () => boolean) => Promise<void>;
  /** What the person chose for a new wallet. Without it no Account opens. */
  setup?: WalletSetup;
} & (
  | { stack: Stack; runtimeId?: string }
  /** Without its network a wallet opens only from a state that it has: here, or in the backup. Never a new empty one. */
  | { stack: null; runtimeId: string }
);

/** The network that the open wallet was started with. */
let openStack: Stack | null = null;

/** The wallet that was open a moment ago, from its own state or from a newer copy of it. */
export const reopenVault = (vault: VaultMeta, seed: string, recovery?: RuntimeRecoveryCandidate): Promise<void> =>
  bootHostedVault(seed, {
    runtimeId: vault.id,
    vaultId: vault.id,
    vaultName: vault.name,
    kind: vault.kind,
    selfLabel: vault.name,
    stack: openStack,
    ...(recovery ? { recovery } : { requireExistingLocalState: true }),
  });

export function assertNetworkGoesOn(recovery: RuntimeRecoveryCandidate, stack: Stack | null = openStack): void {
  if (stack && fromEndedTestnet(recovery, stack.jurisdictions))
    throw new Error('This backup belongs to a test network that has ended. Its test money ended with it. Open the wallet without this backup to start on the new network.');
}

/** A hub that was asked once leaves the saved choice: from then on its owner opens the Account from Home. */
function settleChosenHub(env: RuntimeReplica, hubId: string): void {
  const app = useApp.getState();
  const vault = app.vaults.find(entry => entry.id === env.runtimeId?.toLowerCase());
  if (!vault?.setup) return;
  const { setup, ...rest } = vault;
  const hubIds = setup.hubIds.filter(id => id !== hubId);
  app.addVault(hubIds.length ? { ...rest, setup: { ...setup, hubIds } } : rest);
}

/** The chosen hubs on this Entity's network that it has no Account with yet. */
function hubsToOpen(env: RuntimeReplica, stack: Stack, setup: WalletSetup, entityId: string, signerId: string): StackHub[] {
  const jurisdiction = env.state.eReplicas.get(`${entityId}:${signerId}`)?.state.config.jurisdiction;
  return stack.hubs.filter(hub => setup.hubIds.includes(hub.entityId) &&
    (!jurisdiction || sameJurisdictionIdentity(hub, jurisdiction)) && !accountOpenedOrPending(env, entityId, hub.entityId));
}

/**
 * Opening a hub Account is J-dependent admission: it runs after catch-up.
 * Commands go to the current adapter, so every await rechecks that this
 * session still owns the wallet; a replaced session sends and shows nothing.
 * Only the hubs that the person chose are opened, never another one instead.
 */
export async function openChosenHubAccounts(
  xln: Awaited<ReturnType<typeof getXLN>>,
  env: RuntimeReplica,
  stack: Stack,
  setup: WalletSetup,
  entityId: string,
  signerId: string,
  owns: () => boolean,
): Promise<void> {
  // importEntity initializes a new profile. Unlock/recovery must preserve the
  // committed profile, including an explicitly published name, bio and website.
  const chosen = hubsToOpen(env, stack, setup, entityId, signerId);
  if (!chosen.length || !(await relayConnected(xln, env, owns))) return;
  for (const hub of chosen) {
    if (!hub.online) useApp.getState().toast(`${hub.name} is offline. Open the account from Home once it is online.`, 'danger');
    else try {
      await openHubAccount(xln, env, setup, hub, entityId, signerId, owns);
    } catch (error) {
      if (!owns() || isChainCatchupCancelled(error)) throw error;
      // It stays in the saved choice, so the next start asks it again. The other hubs do not wait for it.
      useApp.getState().toast(`The account with ${hub.name} did not open. ${error instanceof Error ? error.message : String(error)}`, 'danger');
      continue;
    }
    settleChosenHub(env, hub.entityId);
  }
}

/** One opening for a wallet in the browser and for a wallet on an own node: the answers of the setup form, signed. */
export function hubOpeningTxs(setup: WalletSetup, hub: StackHub, money: AnchoredToken): EntityTx[] {
  const automatic = setup.collateral.mode === 'autopilot';
  const creditUsd = BigInt(openingCreditUsd(hub));
  return buildVerifiedHubOpeningTxs({
    hubEntityId: hub.entityId,
    primaryTokenId: money.tokenId,
    primaryCreditAmount: wholeUsdToAnchoredAmount(money, creditUsd),
    usdCreditLimitMinor: creditUsd * 10n ** BigInt(USD_CREDIT_MINOR_DECIMALS),
    extendMultiAssetDefaults: hub.operator,
    disputeConfig: defaultAccountDisputeConfig(),
    rebalancePolicy: automatic ? collateralPolicyAmounts(setup.collateral, money.tokenId) : null,
    otherAssetLimits: automatic ? setup.collateral : null,
    maxRebalanceFeeBps: automatic ? DEFAULT_MAX_REBALANCE_FEE_BPS : 0,
  });
}

async function openHubAccount(
  xln: Awaited<ReturnType<typeof getXLN>>,
  env: RuntimeReplica,
  setup: WalletSetup,
  hub: StackHub,
  entityId: string,
  signerId: string,
  owns: () => boolean,
): Promise<void> {
  // A direct opening needs one verified profile. Fetch the wider graph only on a cache miss.
  if (env.gossip?.getProfile?.(hub.entityId)) {
    await xln.getP2P(env)?.bootstrapEntityRoutes?.([hub.entityId], 750);
  } else {
    await prepareAccountRoutes(xln, env, [hub.entityId]);
  }
  assertSessionOwned(owns);
  // A hub whose role we cannot establish gets no account and no credit.
  try {
    const summaries = await requireAdapter().read<RuntimeAdapterEntitySummary[]>('entities');
    assertSessionOwned(owns);
    if (knownHubRole(hub.entityId, summaries) !== true) throw new Error(`ACCOUNT_PARTY_ROLE_UNAVAILABLE:${entityId}:${hub.entityId}`);
  } catch (error) {
    if (isChainCatchupCancelled(error) || !owns()) throw error;
    useApp
      .getState()
      .toast(
        `${hub.name} has not published that it is a hub yet. Open the account from Home once it is online. (${error instanceof Error ? error.message : String(error)})`,
        'danger',
      );
    return;
  }
  // The user (or another tab) may have opened this Account during those awaits. Decide in the same turn as sending.
  if (accountOpenedOrPending(env, entityId, hub.entityId)) return;
  const money = moneyAsset(findReplicaState(env, entityId)?.state.config.jurisdiction?.usdReferenceTokens);
  if (!money) {
    useApp.getState().toast(`This network names no dollar asset, so no account with ${hub.name} opened by itself. Open it from Home and choose the currency.`, 'danger');
    return;
  }
  await sendEntity(entityId, signerId, hubOpeningTxs(setup, hub, money));
  try {
    await waitFor(
      () => {
        assertSessionOwned(owns);
        return accountReady(env, entityId, hub.entityId);
      },
      `account with ${hub.name}`,
      60_000,
    );
  } catch (error) {
    if (isChainCatchupCancelled(error) || !owns()) throw error;
    // A hub that has an Account with these keys never answers the first frame of another one.
    useApp.getState().toast(`${hub.name} has not opened your account yet. If you used these keys before, load your backup in Settings.`);
  }
}

/** A node that says nothing for this long counts as silent, and a silent network is asked again after the pause. */
const NODE_ANSWER_MS = 15_000;
const SILENT_NETWORK_PAUSE_MS = 5_000;

/**
 * Every network opens once its own watcher authenticated through one captured
 * finalized target. A network that fails keeps only its own Entities behind
 * the fence, is shown on every screen and is asked again until it answers.
 */
export async function resumeWalletChainCatchup(
  env: RuntimeReplica, stack: Stack | null = null,
  newOwners: readonly { entityId: string; signerId: string }[] = [], setup?: WalletSetup,
): Promise<void> {
  const owns = claimChainCatchupOwnership(() => getEmbeddedEnv() === env);
  let opening: readonly string[] = stack && setup
    ? newOwners.filter(owner => hubsToOpen(env, stack, setup, owner.entityId, owner.signerId).length > 0).map(owner => owner.entityId)
    : [];
  useApp.getState().setOpeningFirstHub(opening);
  try {
    const xln = await getXLN();
    assertSessionOwned(owns);
    useApp.getState().setChainSync([]);
    xln.setRuntimeDeliveryReady(env, false);
    const networkOf = (entityId: string): string => findReplicaState(env, entityId)?.state.config.jurisdiction?.name ?? '';
    const names = networksToOpen(env);
    if (!names.length) throw new Error('WALLET_CHAIN_OWNERS_MISSING');
    // A lock or a replacement session detaches this env; its catch-up then ends silently.
    await openEachNetwork(xln, env, names, owns, {
      capture: (name, show, active) => withTowerDeadline(undefined, async () => {
        const adapter = await xln.reconnectJurisdiction(env, name);
        if (!adapter?.getCurrentBlockNumber || !adapter.getFinalityDepth)
          throw new Error(`J_WATCHER_DRAIN_API_MISSING:${name}`);
        void adapter.watcherHalted?.().then(() => {
          if (owns()) show({ state: 'halted', jurisdiction: name });
        });
        const head = Number(await adapter.getCurrentBlockNumber());
        const depth = Number(adapter.getFinalityDepth());
        if (!Number.isSafeInteger(head) || head < 0 || !Number.isSafeInteger(depth) || depth < 0)
          throw new Error(`J_WATCHER_TARGET_INVALID:${head}:${depth}`);
        const targetBlock = Math.max(0, head - depth);
        // A local development chain stands still between transactions; no other chain does. The final
        // block is asked for, since a public node behind a load balancer may not know the newest one yet.
        if (!DEV_CHAIN_IDS.has(adapter.chainId))
          assertNodeFollowsChain(name, (await adapter.provider.getBlock(targetBlock))?.timestamp ?? 0);
        return createChainCatchupProbe(xln, env, [{ adapter, targetBlock }], () => name, show, active);
      }, NODE_ANSWER_MS),
      wait: poll => waitFor(poll, 'chain catch-up', Number.POSITIVE_INFINITY, CHAIN_CATCHUP_POLL_MS),
      startTransport: async () => {
        if (!xln.getP2P(env)) {
          const relayUrl = stack?.relayUrl ?? relayUrlFor(socketOrigin(siteOrigin()));
          xln.startP2P(env, { signerId: String(env.runtimeId), relayUrls: [relayUrl], gossipPollMs: 2_000 });
        }
        // Let the restored outbox dial its recipients before waking the writer.
        const targets = [...new Set((env.pendingNetworkOutputs ?? []).map(output => output.entityId))];
        if (targets.length) await xln.getP2P(env)?.bootstrapEntityRoutes?.(targets, 750);
      },
      publish: views => useApp.getState().setChainSync(views),
      opened: async name => {
        if (!owns() || !stack || !setup) return;
        const owners = newOwners.filter(owner => networkOf(owner.entityId) === name);
        await Promise.all(
          owners.map(async owner => {
            try {
              await openChosenHubAccounts(xln, env, stack, setup, owner.entityId, owner.signerId, owns);
            } catch (error) {
              if (!owns() || isChainCatchupCancelled(error)) return;
              useApp.getState().toast(`Could not open the hub account. ${error instanceof Error ? error.message : String(error)}`, 'danger');
            }
          }),
        );
        // Another network may still be silent; this one is done.
        if (useApp.getState().openingFirstHub !== opening) return;
        opening = opening.filter(entityId => networkOf(entityId) !== name);
        useApp.getState().setOpeningFirstHub(opening);
      },
      pause: () => new Promise(resolve => setTimeout(resolve, SILENT_NETWORK_PAUSE_MS)),
    });
  } catch (error) {
    if (isChainCatchupCancelled(error) || !owns()) return;
    console.error('[hosted] chain catch-up failed; new commands stay paused', error);
    useApp.getState().setChainSync([{ state: 'stopped', error: error instanceof Error ? error.message : String(error) }]);
  } finally {
    if (useApp.getState().openingFirstHub === opening) useApp.getState().setOpeningFirstHub([]);
  }
}

const MANUAL_GATE_KEY = 'xln:gate-manual';

export const clearManualGateFlag = (): void => {
  try {
    globalThis.window?.sessionStorage?.removeItem?.(MANUAL_GATE_KEY);
  } catch {
    // Ignore storage unavailability in non-browser tests.
  }
};

export const setManualGateFlag = (): void => {
  try {
    globalThis.window?.sessionStorage?.setItem?.(MANUAL_GATE_KEY, '1');
  } catch {
    // Ignore storage unavailability in non-browser tests.
  }
};

export const isManualGateRequested = (): boolean => {
  try {
    const win = globalThis.window;
    if (!win) return false;
    if (new URLSearchParams(win.location.search).get('gate') === '1') return true;
    return win.sessionStorage?.getItem?.(MANUAL_GATE_KEY) === '1';
  } catch {
    return false;
  }
};

export function nextDemoRuntimeName(vaults: readonly { name: string }[]): string {
  let max = 0;
  for (const vault of vaults) {
    const match = /^Demo #(\d+)$/.exec(vault.name.trim());
    if (match) {
      const n = Number(match[1]);
      if (Number.isSafeInteger(n) && n > max) max = n;
    }
  }
  return `Demo #${max + 1}`;
}

/** A demo keeps its key on this device for anyone who opens the browser: closing it protects nothing. */
export const opensWithoutPassword = (vault: Pick<VaultMeta, 'id' | 'kind'>): boolean =>
  vault.kind === 'test' && !hasPasswordVault(vault.id);

export function shouldAutoResumeVault(
  vault: { id?: string; kind: string; deviceProtection?: unknown } | undefined,
  opts: { manualGate: boolean; hasPassword: boolean; standby?: boolean; signedOut?: boolean },
): boolean {
  const localKind = vault?.kind === 'test' || vault?.kind === 'brainvault' || vault?.kind === 'mnemonic';
  const signedOut = opts.signedOut ?? isVaultSignedOut(vault?.id);
  return Boolean(
    vault && localKind && vault.deviceProtection && !opts.manualGate && !opts.standby && !signedOut,
  );
}

export async function openFreshTestWallet(options: {
  stack: Stack;
  setup: WalletSetup;
  signal?: AbortSignal;
  onStep?: (step: string) => void;
}): Promise<string> {
  return withPerfWatchdog('open_test_wallet', async mark => {
    const assertNotAborted = () => {
      if (options.signal?.aborted) throw new Error('BOOT_CANCELLED');
    };
    const { stack: activeStack, setup } = options;
    options.onStep?.('Opening your test wallet');
    mark('generateSeed');
    const seed = newTestWalletPhrase(activeStack.jurisdictions.map(chain => chain.chainId));
    const id = runtimeIdForSeed(seed).toLowerCase();
    mark('protectVaultSecrets');
    const deviceProtection = await protectVaultSecrets(id, { seed }, null);
    assertNotAborted();
    mark('lockPreviousRuntime');
    await lockEmbeddedRuntime();
    assertNotAborted();
    const app = useApp.getState();
    app.addVault({ id, name: setup.name, kind: 'test', createdAt: Date.now(), deviceProtection });
    try {
      mark('bootHostedVault');
      await bootHostedVault(seed, {
        vaultId: id,
        vaultName: setup.name,
        kind: 'test',
        selfLabel: setup.name,
        stack: activeStack,
        setup,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onStep ? { onStep: options.onStep } : {}),
      });
    } catch (error) {
      await app.removeVault(id, { preservePasswordVault: true }).catch(() => undefined);
      throw error;
    }
    return id;
  });
}

type NewOwner = { chain: StackJurisdiction; entityId: string; signerId: string; profileName: string };

/**
 * Connect the networks and make the person's own Entity on each: one frame for all networks and one for all Entities,
 * so the WAL commits twice regardless of how many there are.
 */
async function joinNetworks(
  xln: Awaited<ReturnType<typeof getXLN>>, env: RuntimeReplica, seed: string, owners: readonly NewOwner[], step: (text: string) => void,
): Promise<void> {
  const ready = ({ chain }: NewOwner): boolean => Boolean(env.state.jReplicas?.get?.(chain.name)?.contracts?.depository);
  const chains = owners.filter(owner => !ready(owner));
  if (chains[0]) {
    step(chains.length === 1 ? `Joining ${chains[0].chain.name}` : `Joining ${chains.length} Jurisdictions`);
    await sendRuntimeInput({
      runtimeTxs: chains.map(({ chain }) => ({
        type: 'importJ' as const,
        data: {
          name: chain.name,
          chainId: chain.chainId,
          ticker: chain.currency,
          rpcs: [chain.rpcUrl],
          entityRegistryDeploymentBlock: chain.entityRegistryDeploymentBlock,
          blockTimeMs: chain.blockTimeMs,
          contracts: chain.contracts,
        },
      })),
      entityInputs: [],
    });
    await waitFor(() => chains.every(ready), `importJ ${chains.map(({ chain }) => chain.name).join(',')}`, 45_000);
  }
  const missing = owners.filter(owner => !findReplicaState(env, owner.entityId));
  if (!missing[0]) return;
  step(missing.length === 1 ? `Creating your ${missing[0].chain.name} Jurisdiction entity` : `Creating ${missing.length} Jurisdiction entities`);
  await sendRuntimeInput({
    runtimeTxs: missing.map(({ chain, entityId, signerId, profileName }) =>
      xln.importEntity({
        entityId,
        signerId,
        entitySeed: seed,
        data: {
          isProposer: true,
          profileName,
          config: {
            mode: 'proposer-based',
            threshold: 1n,
            validators: [signerId],
            shares: { [signerId]: 1n },
            jurisdiction: {
              address: `jreplica://${chain.name}`,
              name: chain.name,
              chainId: chain.chainId,
              blockTimeMs: chain.blockTimeMs,
              entityRegistryAddress: chain.contracts.entityRegistry,
              depositoryAddress: chain.contracts.depository,
            },
          },
        },
      }),
    ),
    entityInputs: [],
  });
  await waitFor(
    () => missing.every(owner => Boolean(findReplicaState(env, owner.entityId))),
    `importReplica ${missing.map(({ chain }) => chain.name).join(',')}`,
    45_000,
  );
}

/** Open the person's wallet on a network where they have none yet. The wallet follows a network only from here on. */
export async function openNetwork(name: string): Promise<string> {
  const env = getEmbeddedEnv();
  const stack = openStack;
  const { activeVaultId, sessionSeeds, vaults } = useApp.getState();
  const vault = vaults.find(entry => entry.id === activeVaultId);
  const seed = vault && sessionSeeds[vault.id];
  const chain = stack?.jurisdictions.find(entry => entry.name === name);
  if (!env || !stack || !chain || !vault || !seed) throw new Error(`Unlock your wallet on this device to open it on ${name}.`);
  const xln = await getXLN();
  const [address] = xln.prewarmNumericSigners(seed, [String(deriveJurisdictionSignerIndex(chain.name) + 1)]);
  if (!address) throw new Error(`STACK_SIGNER_PREWARM_MISSING:${chain.key}`);
  const signerId = address.toLowerCase();
  const entityId = String(xln.generateLazyEntityId([signerId], 1n)).toLowerCase();
  await joinNetworks(xln, env, seed, [{ chain, entityId, signerId, profileName: `${vault.name} ${chain.name}` }], () => undefined);
  if (getEmbeddedEnv() !== env) throw new Error('RUNTIME_SESSION_CHANGED');
  void resumeWalletChainCatchup(env, stack);
  return entityId;
}

let bootInFlight: Promise<void> | null = null;

/**
 * Boot a personal runtime against the stack: import its jurisdiction over RPC,
 * create the entity, join the relay, publish a profile and open accounts with
 * the chosen hubs. Idempotent on a restored runtime. The hub answers over the
 * network, so the account may still be pending when Home opens.
 */
export async function bootHostedVault(seed: string, options: HostedVaultOptions): Promise<void> {
  if (bootInFlight) await bootInFlight.catch(() => undefined);
  const run = runBootHostedVault(seed, options);
  bootInFlight = run;
  try {
    await run;
  } finally {
    if (bootInFlight === run) bootInFlight = null;
  }
}

async function runBootHostedVault(seed: string, options: HostedVaultOptions): Promise<void> {
  return withPerfWatchdog('boot_hosted_vault', async mark => {
  const assertNotAborted = (): void => {
    if (options.signal?.aborted) throw new Error('BOOT_CANCELLED');
  };
  const { stack } = options;
  if (options.kind === 'test' && stack) assertDemoNetwork(stack.jurisdictions.map(chain => chain.chainId));
  if (options.recovery) assertNetworkGoesOn(options.recovery, stack);
  const step = (text: string): void => {
    assertNotAborted();
    mark(text);
    options.onStep?.(text);
  };
  const appBeforeBoot = useApp.getState();
  const savedVault = appBeforeBoot.vaults.find(v => v.id === options.vaultId);
  const createdNewVault = !savedVault;
  // The page may have closed before the chosen hubs were asked. A restored wallet has its Accounts already.
  const setup = options.recovery ? undefined : (options.setup ?? savedVault?.setup);
  let ownershipLostAtFinalize = false;
  openStack = stack;
  useApp.getState().setBooting(true);
  try {
    assertNotAborted();
    // Keep the wallet discoverable while bootstrapping; rolled back in catch if creation fails.
    const app = useApp.getState();
    if (createdNewVault) {
      app.addVault({ id: options.vaultId, name: options.vaultName, kind: options.kind, createdAt: Date.now() });
    }
    step('Starting your runtime');
    mark('getXLN');
    const xln = await getXLN();
    assertNotAborted();
    if (stack?.jurisdictionsPayload && stack.jurisdictionsFetchedAt !== undefined && stack.apiBase === siteOrigin()) {
      xln.seedBrowserJurisdictionsCache(stack.jurisdictionsPayload, stack.jurisdictionsFetchedAt);
    }
    // Replay can sign for any local jurisdiction before main() returns. Warm
    // every seed-derived EOA used at creation from one BIP-39 root before the
    // WAL opens; numeric signer 1 is also the Runtime id main() reuses.
    mark('prewarmSigners');
    const chains = stack?.jurisdictions ?? [];
    const signerIndex = (chain: Stack['jurisdictions'][number]): number =>
      chain.key === stack?.jurisdiction.key ? 0 : deriveJurisdictionSignerIndex(chain.name);
    const addresses = xln.prewarmNumericSigners(
      seed,
      chains.length ? chains.map(chain => String(signerIndex(chain) + 1)) : ['1'],
    );
    const signerIds = new Map(
      chains.map((chain, index) => {
        const address = addresses[index];
        if (!address) throw new Error(`STACK_SIGNER_PREWARM_MISSING:${chain.key}`);
        return [chain.key, address.toLowerCase()] as const;
      }),
    );
    const runtimeId = stack ? signerIds.get(stack.jurisdiction.key) : addresses[0]?.toLowerCase();
    if (!runtimeId) throw new Error('STACK_PRIMARY_SIGNER_MISSING');
    if (options.runtimeId && options.runtimeId.toLowerCase() !== runtimeId)
      throw new Error('Wallet identity mismatch.');
    mark('connectEmbedded');
    await connectEmbedded(seed, runtimeId, options.recovery);
    assertNotAborted();
    const env = getEmbeddedEnv();
    if (!env) throw new Error('EMBEDDED_ENV_MISSING');
    const startedEmpty = env.state.eReplicas.size === 0;
    if (options.recovery || startedEmpty) {
      forgetBackups(options.vaultId);
      forgetPaymentTerminalCursor(runtimeId);
    }
    const signerId = runtimeId;
    const entityId = String(xln.generateLazyEntityId([signerId], 1n)).toLowerCase();
    const freshTestnet = await startsEmpty(options.vaultId, () => stack);
    const firstStart = createdNewVault || freshTestnet || startedEmpty;
    if (options.requireExistingLocalState && !options.recovery && !freshTestnet) {
      if (!findReplicaState(env, entityId) || !env.state.jReplicas.size) {
        throw new Error(
          'WALLET_LOCAL_STATE_MISSING: Local wallet state was cleared on this browser. Restore from your backup or re-import with recovery.',
        );
      }
    }
    // Catch up every replica, but never grant fresh credit on unlock, recovery or reconnect.
    let newOwners: { entityId: string; signerId: string }[] = [];
    if (!stack) {
      if (!findReplicaState(env, entityId) || !env.state.jReplicas.size) throw new Error('WALLET_LOCAL_STATE_MISSING');
      if (options.kind === 'test') assertDemoNetwork([...env.state.jReplicas.values()].map(chain => chain.chainId));
    } else {
      const j = stack.jurisdiction;

      // The entity lives on the primary, swaps may cross into the others.
      // Stable secondary HD paths keep primary identity independent of order.
      const chainOwner = (chain: (typeof stack.jurisdictions)[number]) => {
        const chainSignerId = signerIds.get(chain.key);
        if (!chainSignerId) throw new Error(`STACK_JURISDICTION_SIGNER_MISSING:${chain.key}`);
        const chainEntityId =
          chain.key === j.key ? entityId : String(xln.generateLazyEntityId([chainSignerId], 1n)).toLowerCase();
        return { entityId: chainEntityId, signerId: chainSignerId };
      };
      // The wallet screen opens on committed state. Until the watcher of its
      // jurisdiction finishes its first authenticated pass, an Entity stays behind
      // the Runtime's j-catchup fence: it admits only chain joins and holds peer
      // input, due hooks and J submission, and no P2P transport exists before the
      // first jurisdiction opens. Stale J height would admit HTLC
      // reveals past revealBeforeHeight and sign over unseen disputes.
      xln.setRuntimeDeliveryReady(env, false);

      // The wallet follows only the networks that its owner chose or already uses, however many this site names.
      const chosen = new Set(setup || firstStart ? setup?.networks ?? suggestedNetworks(stack) : []);
      const owners = stack.jurisdictions
        .filter(chain => chain.key === j.key || chosen.has(chain.key) || env.state.jReplicas.has(chain.name))
        .map((chain): NewOwner => ({
          chain, ...chainOwner(chain), profileName: chain.key === j.key ? options.selfLabel : `${options.selfLabel} ${chain.name}`,
        }));
      // A retry finds the Entities of its own failed first boot, and still has to open their chosen Accounts.
      if (setup) newOwners = firstStart || savedVault?.setup ? owners : owners.filter(owner => !findReplicaState(env, owner.entityId));
      await joinNetworks(xln, env, seed, owners, step);
    }
    step('Ready');
    void resumeWalletChainCatchup(env, stack, newOwners, setup);

    const finalized = await finalizeHostedBoot({
      ...(options.afterOpen ? { afterOpen: options.afterOpen } : {}),
      isSessionOwned: () => getEmbeddedEnv() === env && useApp.getState().adapterStatus === 'connected',
      commitSession: () => {
        clearManualGateFlag();
        clearVaultSignedOut(options.vaultId);
        // The wallet opens where its owner left it, for example on another network.
        const last = savedVault?.entityId;
        app.setActiveEntityId(last && findReplicaState(env, last) ? last : entityId);
        app.setActiveVault(options.vaultId);
        if (freshTestnet) localStorage.removeItem(firstTestnetOpenKey(options.vaultId));
        app.unlockSeed(options.vaultId, seed);
        const opened = useApp.getState().vaults.find(vault => vault.id === options.vaultId);
        if (opened) app.addVault({
          ...opened,
          ...(options.brainvault ? { brainvault: options.brainvault } : {}),
          ...(options.deviceProtection ? { deviceProtection: options.deviceProtection } : {}),
          ...(setup && firstStart ? { setup } : {}),
        });
      },
      clearSignerKeys: () => peekXLN()?.clearSignerKeys(seed),
      lockAll: () => useApp.getState().lockAll(),
    });
    if (finalized === 'ownership_lost') {
      ownershipLostAtFinalize = true;
      throw new Error('WALLET_OPEN_IN_OTHER_TAB');
    }
  } catch (error) {
    if (ownershipLostAtFinalize) throw error;
    // No failed boot keeps a Runtime, orphan newly-added vault, or this seed's keys in memory.
    await rollbackFailedBoot({
      createdNewVault,
      error,
      lockRuntime: lockEmbeddedRuntime,
      clearSignerKeys: () => peekXLN()?.clearSignerKeys(seed),
      removeVault: () => useApp.getState().removeVault(options.vaultId, { preservePasswordVault: true }),
    });
  } finally {
    useApp.getState().setBooting(false);
  }
  });
}
