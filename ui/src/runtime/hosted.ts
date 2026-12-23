import { loadHubDirectory, type HubDirectoryEntry } from '@xln/frontend/lib/utils/onboarding/hub-directory';
import { asTokenId } from '@xln/core/protocol/units';
import { getJurisdictionIdentityRef, sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { assertDemoNetwork, newTestWalletPhrase } from '@xln/frontend/lib/config/demo-accounts';
import { hasPasswordVault } from '@xln/frontend/lib/security/passwordVault';
import { protectVaultSecrets } from '@xln/frontend/lib/security/vaultProtection';
import { DEV_CHAIN_IDS } from '@xln/core/jurisdiction/adapter/chain-ids';
import { runtimeIdForSeed } from './keys';
import { prepareAccountRoutes } from './account-routes';
import {
  assertNodeFollowsChain,
  assertSessionOwned,
  claimChainCatchupOwnership,
  CHAIN_CATCHUP_POLL_MS,
  createChainCatchupProbe,
  isChainCatchupCancelled,
  openAfterChainCatchup,
} from './chain-catchup';
import {
  getHubOpeningCredit,
  hydrateJurisdictionPolicyDefaults,
} from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { sendRuntimeInput } from './commands';
import { getXLN, peekXLN } from './xln-loader';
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
import { fetchRelayObservedQuoteBooks } from '@xln/frontend/lib/components/Trading/observed-quote-books';
import { buildVerifiedHubOpeningTxs } from './financial/hub-opening';
import { entityTxOpensAccount } from './financial/open-account-match';
import type { EntityTx, RuntimeAdapterEntitySummary, RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import { defaultAccountDisputeConfig } from '@xln/core/account/config/dispute-config';
import { deriveJurisdictionSignerIndex } from '@xln/core/jurisdiction/machine/config/signer-derivation';
import { useApp, type VaultKind, type VaultMeta } from './store';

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
  jurisdictionsPayload?: Record<string, unknown>;
  /** The hub the user picked for the first Account; without it only the site operator's own hubs qualify. */
  firstHubId?: string;
  preflight?: RetiredTestnetPreflight;
};

const USDC = asTokenId(1);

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
    if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 1) return [];
    return [
      {
        key,
        primary: config['primary'] === true,
        jurisdiction: {
          key,
          name: String(config['name'] || key),
          chainId,
          rpcUrl: resolveRpcUrl(rpc, apiBase),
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
export async function detectStack(apiBase: string = window.location.origin, restart?: TestnetRestart): Promise<Stack | null> {
  // One deadline for discovery. An offline or failed catalog needs no Hub lookup.
  const signal = AbortSignal.timeout(8_000);
  const jurisdictionsPayload = await fetchJurisdictions(apiBase, signal);
  const jurisdictions = pickJurisdictions(jurisdictionsPayload, apiBase);
  const jurisdiction = jurisdictions[0];
  if (!jurisdiction) return null;
  stackJurisdictionsCache.set(apiBase, jurisdictions);
  // Clearing a retired testnet is reported once, so it runs only when nothing after it can fail on I/O.
  const hubs = await loadHubDirectory(apiBase, signal);
  const preflight = await reconcileRetiredTestnetPayload(jurisdictionsPayload, {
    development: import.meta.env.DEV,
    hostname: window.location.hostname,
  }, {}, restart);
  return { apiBase, relayUrl: relayUrlFor(socketOrigin(apiBase)), jurisdiction, jurisdictions, jurisdictionsPayload, hubs, preflight };
}

export type HostedVaultOptions = {
  vaultId: string;
  vaultName: string;
  kind: VaultKind;
  brainvault?: NonNullable<VaultMeta['brainvault']>;
  selfLabel: string;
  requireExistingLocalState?: boolean;
  recovery?: RuntimeRecoveryCandidate;
  signal?: AbortSignal;
  onStep?: (step: string) => void;
  afterOpen?: (isSessionOwned: () => boolean) => Promise<void>;
} & (
  | { stack: Stack; runtimeId?: string }
  /** Offline unlock requires the identity of an existing local wallet, never a new empty wallet. */
  | { stack: null; runtimeId: string; recovery?: never }
);

/**
 * The first hub Account is J-dependent admission: it runs after catch-up.
 * Commands go to the current adapter, so every await rechecks that this
 * session still owns the wallet; a replaced session sends and shows nothing.
 */
export async function openFirstHubAccount(
  xln: Awaited<ReturnType<typeof getXLN>>,
  env: RuntimeReplica,
  stack: Stack,
  entityId: string,
  signerId: string,
  owns: () => boolean,
): Promise<void> {
  // importEntity initializes a new profile. Unlock/recovery must preserve the
  // committed profile, including an explicitly published name, bio and website.
  const entityJurisdiction = env.state.eReplicas.get(`${entityId}:${signerId}`)?.state.config.jurisdiction;
  const matchingHubs = entityJurisdiction
    ? stack.hubs.filter(entry => sameJurisdictionIdentity(entry, entityJurisdiction))
    : stack.hubs;
  const alreadyStarted = () => Boolean(findReplicaState(env, entityId)?.state.accounts.size) || openAccountPending(env, entityId);
  if (alreadyStarted()) return;
  // Anyone may list a hub, so a wallet never extends credit to a stranger's hub on its own.
  const hub = matchingHubs.find(entry => entry.online && entry.entityId === stack.firstHubId)
    ?? matchingHubs.find(entry => entry.online && entry.operator);
  if (hub && (await relayConnected(xln, env, owns))) {
    // A direct opening needs one verified profile. Fetch the wider graph only on a cache miss.
    if (env.gossip?.getProfile?.(hub.entityId)) {
      await xln.getP2P(env)?.bootstrapEntityRoutes?.([hub.entityId], 750);
    } else {
      await prepareAccountRoutes(xln, env, [hub.entityId]);
    }
    assertSessionOwned(owns);
    // A hub whose role we cannot establish gets no account and no credit.
    let roleKnown = false;
    try {
      const summaries = await requireAdapter().read<RuntimeAdapterEntitySummary[]>('entities');
      assertSessionOwned(owns);
      if (knownHubRole(hub.entityId, summaries) !== true) throw new Error(`ACCOUNT_PARTY_ROLE_UNAVAILABLE:${entityId}:${hub.entityId}`);
      roleKnown = true;
    } catch (error) {
      if (isChainCatchupCancelled(error) || !owns()) throw error;
      useApp
        .getState()
        .toast(
          `${hub.name} has not published that it is a hub yet. Open the account from Home once it is online. (${error instanceof Error ? error.message : String(error)})`,
          'danger',
        );
    }
    if (roleKnown) {
      const [observedQuotes] = await Promise.all([
        fetchRelayObservedQuoteBooks(
          stack.relayUrl,
          hub.entityId,
          getJurisdictionIdentityRef(entityJurisdiction),
          requireAdapter(),
          entityId,
        ),
        hydrateJurisdictionPolicyDefaults(stack.jurisdiction.name, () => assertSessionOwned(owns), stack.jurisdictionsPayload),
      ]);
      assertSessionOwned(owns);
      // The user (or another tab) may have opened this Account while the
      // automatic open awaited the network; decide in the same turn as sending.
      if (alreadyStarted()) return;
      await sendEntity(
        entityId,
        signerId,
        buildVerifiedHubOpeningTxs({
          hubEntityId: hub.entityId,
          primaryTokenId: USDC,
          primaryCreditAmount: getHubOpeningCredit(USDC),
          extendMultiAssetDefaults: true,
          disputeConfig: defaultAccountDisputeConfig(),
          ...(observedQuotes ? { observedQuotes } : {}),
        }),
      );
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
        useApp.getState().toast(`${hub.name} has not answered yet; the account opens when it does.`);
      }
    }
  }
}

/**
 * The existing drain criterion for every attached jurisdiction: each watcher
 * authenticates through one captured finalized target before the fence opens.
 * A failure keeps the fence closed and is shown, never retried silently.
 */
export async function resumeWalletChainCatchup(
  env: RuntimeReplica, stack: Stack | null = null,
  newOwners: readonly { entityId: string; signerId: string }[] = [],
): Promise<void> {
  const owns = claimChainCatchupOwnership(() => getEmbeddedEnv() === env);
  const opening = stack ? newOwners.map(owner => owner.entityId) : [];
  useApp.getState().setOpeningFirstHub(opening);
  try {
    const xln = await getXLN();
    assertSessionOwned(owns);
    xln.setRuntimeDeliveryReady(env, false);
    const owners = [...env.state.eReplicas.values()];
    if (!owners.length) throw new Error('WALLET_CHAIN_OWNERS_MISSING');
    const nameOf = (chainId: number): string =>
      [...env.state.jReplicas.values()].find(chain => chain.chainId === chainId)?.name ?? `Chain ${chainId}`;
    const targets = await Promise.all(
      owners.map(async owner => {
        const adapter = xln.getEntityJAdapter(env, owner.entityId, owner.signerId);
        if (!adapter?.getCurrentBlockNumber || !adapter.getFinalityDepth)
          throw new Error(`J_WATCHER_DRAIN_API_MISSING:${owner.entityId}`);
        const head = Number(await adapter.getCurrentBlockNumber());
        const depth = Number(adapter.getFinalityDepth());
        if (!Number.isSafeInteger(head) || head < 0 || !Number.isSafeInteger(depth) || depth < 0)
          throw new Error(`J_WATCHER_TARGET_INVALID:${head}:${depth}`);
        const targetBlock = Math.max(0, head - depth);
        // A local development chain stands still between transactions; no other chain does. The final
        // block is asked for, since a public node behind a load balancer may not know the newest one yet.
        if (!DEV_CHAIN_IDS.has(adapter.chainId))
          assertNodeFollowsChain(nameOf(adapter.chainId), (await adapter.provider.getBlock(targetBlock))?.timestamp ?? 0);
        return { adapter, targetBlock };
      }),
    );
    // A lock or a replacement session detaches this env; its catch-up then ends silently.
    const probe = createChainCatchupProbe(xln, env, targets, nameOf, useApp.getState().setChainSync, owns);
    await openAfterChainCatchup(
      xln,
      env,
      probe,
      owns,
      poll => waitFor(poll, 'chain catch-up', Number.POSITIVE_INFINITY, CHAIN_CATCHUP_POLL_MS),
      async () => {
        if (!xln.getP2P(env)) {
          const relayUrl = stack?.relayUrl ?? relayUrlFor(socketOrigin(window.location.origin));
          xln.startP2P(env, { signerId: String(env.runtimeId), relayUrls: [relayUrl], gossipPollMs: 2_000 });
        }
        // Let the restored outbox dial its recipients before waking the writer.
        const targets = [...new Set((env.pendingNetworkOutputs ?? []).map(output => output.entityId))];
        if (targets.length) await xln.getP2P(env)?.bootstrapEntityRoutes?.(targets, 750);
      },
    );
    if (!owns()) return;
    if (stack) {
      await Promise.all(
        newOwners.map(async owner => {
          try {
            await openFirstHubAccount(xln, env, stack, owner.entityId, owner.signerId, owns);
          } catch (error) {
            if (!owns() || isChainCatchupCancelled(error)) return;
            useApp.getState().toast(`Could not open the hub account. ${error instanceof Error ? error.message : String(error)}`, 'danger');
          }
        }),
      );
    }
  } catch (error) {
    if (isChainCatchupCancelled(error) || !owns()) return;
    console.error('[hosted] chain catch-up failed; new commands stay paused', error);
    useApp.getState().setChainSync(null);
    useApp
      .getState()
      .toast(
        `Chain sync stopped, so new payments stay paused. Reopen the wallet to retry. (${error instanceof Error ? error.message : String(error)})`,
        'danger',
      );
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
  vault: { kind: string; deviceProtection?: unknown } | undefined,
  opts: { manualGate: boolean; hasPassword: boolean; standby?: boolean },
): boolean {
  return Boolean(
    vault && vault.kind === 'test' && vault.deviceProtection && !opts.hasPassword && !opts.manualGate && !opts.standby,
  );
}

export async function openFreshTestWallet(options?: {
  stack?: Stack | null;
  replaceVaultId?: string;
  signal?: AbortSignal;
  onStep?: (step: string) => void;
}): Promise<string> {
  return withPerfWatchdog('open_test_wallet', async mark => {
    const assertNotAborted = () => {
      if (options?.signal?.aborted) throw new Error('BOOT_CANCELLED');
    };
    mark('detectStack');
    const activeStack = options?.stack ?? (await detectStack());
    assertNotAborted();
    if (!activeStack) {
      throw new Error('No xln network answers at this address. Open the wallet from a running stack (bun run dev, or xln.finance/ui).');
    }
    options?.onStep?.('Opening your test wallet');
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
    const demoName = nextDemoRuntimeName(app.vaults);
    if (options?.replaceVaultId) {
      await app.removeVault(options.replaceVaultId);
    }
    app.addVault({ id, name: demoName, kind: 'test', createdAt: Date.now(), deviceProtection });
    try {
      mark('bootHostedVault');
      await bootHostedVault(seed, {
        vaultId: id,
        vaultName: demoName,
        kind: 'test',
        selfLabel: demoName,
        stack: activeStack,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onStep ? { onStep: options.onStep } : {}),
      });
    } catch (error) {
      await app.removeVault(id, { preservePasswordVault: true }).catch(() => undefined);
      throw error;
    }
    return id;
  });
}

let bootInFlight: Promise<void> | null = null;

/**
 * Boot a personal runtime against the stack: import its jurisdiction over RPC,
 * create the entity, join the relay, publish a profile and open an account with
 * the first hub. Idempotent on a restored runtime. The hub answers over the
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
  const step = (text: string): void => {
    mark(text);
    options.onStep?.(text);
  };
  const appBeforeBoot = useApp.getState();
  const createdNewVault = !appBeforeBoot.vaults.some(v => v.id === options.vaultId);
  let ownershipLostAtFinalize = false;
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
    const signerId = runtimeId;
    const entityId = String(xln.generateLazyEntityId([signerId], 1n)).toLowerCase();
    const firstOpenKey = firstTestnetOpenKey(options.vaultId);
    const freshTestnet = stack?.preflight?.ephemeralTestnet && localStorage.getItem(firstOpenKey) === '1';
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

      // Every chain the stack runs: the entity lives on the primary, swaps may cross into the others.
      // Stable secondary HD paths keep primary identity independent of order.
      const chainOwner = (chain: (typeof stack.jurisdictions)[number]) => {
        const chainSignerId = signerIds.get(chain.key);
        if (!chainSignerId) throw new Error(`STACK_JURISDICTION_SIGNER_MISSING:${chain.key}`);
        const chainEntityId =
          chain.key === j.key ? entityId : String(xln.generateLazyEntityId([chainSignerId], 1n)).toLowerCase();
        return { entityId: chainEntityId, signerId: chainSignerId };
      };
      // The wallet screen opens on committed state. Until every jurisdiction's
      // watcher finishes its first authenticated pass, the Runtime's j-catchup
      // fence admits only chain joins, holds peer input, due hooks and J
      // submission, and no P2P transport exists: stale J height would admit HTLC
      // reveals past revealBeforeHeight and sign over unseen disputes. Batch all
      // missing importJ into one frame and all missing importEntity into one frame
      // (2 WAL commits total regardless of chain count) while the fence is closed.
      xln.setRuntimeDeliveryReady(env, false);

      const isChainReady = (chain: (typeof stack.jurisdictions)[number]): boolean =>
        Boolean(env.state.jReplicas?.get?.(chain.name)?.contracts?.depository);
      const missingChains = stack.jurisdictions.filter(chain => !isChainReady(chain));
      const firstMissingChain = missingChains[0];
      if (firstMissingChain) {
        step(missingChains.length === 1 ? `Joining ${firstMissingChain.name}` : `Joining ${missingChains.length} chains`);
        await sendRuntimeInput({
          runtimeTxs: missingChains.map(chain => ({
            type: 'importJ' as const,
            data: {
              name: chain.name,
              chainId: chain.chainId,
              ticker: 'USDC',
              rpcs: [chain.rpcUrl],
              entityRegistryDeploymentBlock: chain.entityRegistryDeploymentBlock,
              blockTimeMs: chain.blockTimeMs,
              contracts: chain.contracts,
            },
          })),
          entityInputs: [],
        });
        await waitFor(
          () => missingChains.every(isChainReady),
          `importJ ${missingChains.map(chain => chain.name).join(',')}`,
          45_000,
        );
      }

      const missingEntities = stack.jurisdictions
        .map(chain => ({ chain, primary: chain.key === j.key, ...chainOwner(chain) }))
        .filter(item => !findReplicaState(env, item.entityId));
      const firstMissingEntity = missingEntities[0];
      if (!options.recovery) newOwners = missingEntities;
      if (firstMissingEntity) {
        step(
          missingEntities.length === 1
            ? `Creating your ${firstMissingEntity.chain.name} entity`
            : `Creating ${missingEntities.length} chain entities`,
        );
        await sendRuntimeInput({
          runtimeTxs: missingEntities.map(({ chain, primary, entityId: chainEntityId, signerId: chainSignerId }) =>
            xln.importEntity({
              entityId: chainEntityId,
              signerId: chainSignerId,
              entitySeed: seed,
              data: {
                isProposer: true,
                profileName: primary ? options.selfLabel : `${options.selfLabel} ${chain.name}`,
                config: {
                  mode: 'proposer-based',
                  threshold: 1n,
                  validators: [chainSignerId],
                  shares: { [chainSignerId]: 1n },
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
          () => missingEntities.every(item => Boolean(findReplicaState(env, item.entityId))),
          `importReplica ${missingEntities.map(item => item.chain.name).join(',')}`,
          45_000,
        );
      }
    }
    void resumeWalletChainCatchup(env, stack, newOwners);

    step('Ready');
    clearManualGateFlag();
    const finalized = await finalizeHostedBoot({
      ...(options.afterOpen ? { afterOpen: options.afterOpen } : {}),
      isSessionOwned: () => getEmbeddedEnv() === env && useApp.getState().adapterStatus === 'connected',
      commitSession: () => {
        app.setActiveEntityId(entityId);
        app.setActiveVault(options.vaultId);
        if (freshTestnet) localStorage.removeItem(firstOpenKey);
        app.unlockSeed(options.vaultId, seed);
        const opened = useApp.getState().vaults.find(vault => vault.id === options.vaultId);
        if (opened && options.brainvault) app.addVault({ ...opened, brainvault: options.brainvault });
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
