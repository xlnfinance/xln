import { getAddress, JsonRpcProvider } from 'ethers';
import { deriveDelta, isLeftEntity } from '../../../../account/utils';
import { isCrossJurisdictionRouteExpired } from '../../../../extensions/cross-j';
import { getJurisdictionIdentityRef } from '../../../../jurisdiction/machine/jurisdiction-runtime';
import { requireBoundaryRecord } from '../../../../protocol/boundary-validation';
import { getHostedWalletBindings } from '../../../../runtime/j-submit/evm/hosted-wallet-binding';
import { getLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { AccountReplica } from '../../../../types/account';
import { readPocMakerQuote } from '../../../../scenarios/usdc-poc/cross-swap';
import { readHubAccountCommit } from '../../../../scenarios/usdc-poc/hub-proof';
import { readPocPayoutTimestamp, requirePayoutTerms } from '../../../../scenarios/usdc-poc/journey/payout-terms';
import {
  decodeEntitySummaries,
  selectLocalHubIdentity,
} from '../../../../scripts/operations/hlt/boundary/worker-boundary';
import type { RuntimeAdapterEntitySummary } from '../../../runtime-adapter/types';
import { RuntimeAdapterError } from '../../../runtime-adapter/errors';
import { RemoteRuntimeAdapter } from '../../../runtime-adapter/remote';
import { requireHostedCommandReady } from '../command';
import { HostedWalletRequestError } from '../session';
import { readJourneyFeeCeilings, type JourneyFees } from './fees';

export const sourceAmount = 1_000_000n;

export type HostedJourneyOperator = Readonly<{
  wsUrl: string;
  authKey: string;
  mmHealthUrl: string;
  feeCeilings: JourneyFees;
}>;

export const readHostedJourneyOperator = (
  env: Readonly<Record<string, string | undefined>>,
): HostedJourneyOperator | undefined => {
  const wsUrl = env['XLN_HOSTED_WALLET_HUB_WS_URL'];
  const authKey = env['XLN_HOSTED_WALLET_HUB_INSPECT_KEY'];
  const mmHealthUrl = env['XLN_HOSTED_WALLET_MM_HEALTH_URL'];
  const feeCeilings = env['XLN_HOSTED_WALLET_FEE_CEILINGS_JSON'];
  if (!wsUrl && !authKey && !mmHealthUrl && !feeCeilings) return undefined;
  if (
    !wsUrl ||
    !authKey ||
    !mmHealthUrl ||
    !feeCeilings ||
    !['ws:', 'wss:'].includes(new URL(wsUrl).protocol) ||
    !['http:', 'https:'].includes(new URL(mmHealthUrl).protocol)
  )
    throw new Error('HOSTED_JOURNEY_OPERATOR_CONFIGURATION_INCOMPLETE');
  return { wsUrl, authKey, mmHealthUrl, feeCeilings: readJourneyFeeCeilings(feeCeilings) };
};

export const holdJourney = (reason: string): never => {
  throw new HostedWalletRequestError(409, reason);
};

const resolveAdapter = (env: RuntimeReplica, binding: ReturnType<typeof getHostedWalletBindings>[number]) => {
  const adapter = getLiveJAdapter(env, binding.jurisdictionName);
  if (
    adapter?.mode !== 'rpc' ||
    adapter.chainId !== binding.chainId ||
    !(adapter.provider instanceof JsonRpcProvider) ||
    adapter.addresses.depository.toLowerCase() !== binding.depositoryAddress.toLowerCase() ||
    adapter.addresses.entityProvider.toLowerCase() !== binding.entityProviderAddress.toLowerCase()
  ) {
    throw new HostedWalletRequestError(503, 'HOSTED_JOURNEY_STACK_UNAVAILABLE');
  }
  return { ...binding, adapter, provider: adapter.provider };
};

export const resolveHostedJourneyAdapters = (env: RuntimeReplica, wallet: string) => {
  const bindings = getHostedWalletBindings(env, wallet);
  const sourceBoard = bindings.find(row => row.boardWeight === 1n);
  const targetBoard = bindings.find(row => row.boardWeight === 2n);
  if (bindings.length !== 2 || !sourceBoard || !targetBoard || targetBoard.chainId === sourceBoard.chainId)
    throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_ENTITIES_NOT_BOUND');
  return { source: resolveAdapter(env, sourceBoard), target: resolveAdapter(env, targetBoard) };
};

export const resolveStack = async (binding: ReturnType<typeof resolveAdapter>) => {
  const token = (await binding.adapter.getTokenRegistry()).find(
    row => row.tokenId === 1 && row.tokenType === 0 && row.symbol === 'USDC' && row.decimals === 6,
  );
  if (!token) throw new HostedWalletRequestError(503, 'HOSTED_JOURNEY_USDC_NOT_REGISTERED');
  return { ...binding, token, stackId: getJurisdictionIdentityRef(binding) };
};

type HubAdapter = RemoteRuntimeAdapter;
type JourneyStack = Awaited<ReturnType<typeof resolveStack>>;

const resolveHub = (stack: JourneyStack, peers: RuntimeAdapterEntitySummary[], hub: HubAdapter) => {
  const identity = selectLocalHubIdentity(peers, hub.runtimeId, stack.chainId);
  const policy = peers.find(peer => peer.entityId === identity.entityId)?.jurisdiction;
  if (
    getJurisdictionIdentityRef(policy) !== stack.stackId ||
    policy?.entityProviderAddress?.toLowerCase() !== stack.entityProviderAddress.toLowerCase()
  )
    holdJourney('HOSTED_JOURNEY_HUB_STACK_CHANGED');
  return { ...stack, hubEntityId: identity.entityId, hubSigner: getAddress(identity.signerId).toLowerCase() };
};

export type JourneyLeg = ReturnType<typeof resolveHub>;
export type JourneyViewLeg = Pick<JourneyLeg,
  'entityId' | 'hubEntityId' | 'chainId' | 'depositoryAddress' | 'entityProviderAddress' | 'replica' | 'adapter' | 'provider'> & {
  token: Pick<JourneyLeg['token'], 'address' | 'tokenId'>;
};

export const journeyLegView = ({
  entityId,
  hubEntityId,
  chainId,
  depositoryAddress,
  entityProviderAddress,
  token,
}: JourneyViewLeg) => ({
  entityId,
  hubEntityId,
  chainId,
  depositoryAddress: depositoryAddress.toLowerCase(),
  entityProviderAddress: entityProviderAddress.toLowerCase(),
  tokenAddress: token.address.toLowerCase(),
  tokenId: token.tokenId,
});

type BoundLeg = ReturnType<typeof journeyLegView>;
const bindViewLeg = (binding: ReturnType<typeof resolveAdapter>, leg: BoundLeg): JourneyViewLeg => {
  if (binding.entityId !== leg.entityId || binding.chainId !== leg.chainId ||
      binding.depositoryAddress.toLowerCase() !== leg.depositoryAddress ||
      binding.entityProviderAddress.toLowerCase() !== leg.entityProviderAddress)
    return holdJourney('HOSTED_JOURNEY_BINDINGS_CHANGED');
  return { ...binding, hubEntityId: leg.hubEntityId, token: { address: leg.tokenAddress, tokenId: leg.tokenId } };
};

export const readAuthorizedJourneyTargets = (
  env: RuntimeReplica, wallet: string, terms: { source: BoundLeg; target: BoundLeg; targetGross: bigint },
) => {
  const { source, target } = resolveHostedJourneyAdapters(env, wallet);
  return { source: bindViewLeg(source, terms.source), target: bindViewLeg(target, terms.target), targetCredit: terms.targetGross };
};

const readMarket = async (env: RuntimeReplica, wallet: string, hub: HubAdapter) => {
  const { source: sourceBinding, target: targetBinding } = resolveHostedJourneyAdapters(env, wallet);
  const [sourceStack, targetStack, peers] = await Promise.all([
    resolveStack(sourceBinding),
    resolveStack(targetBinding),
    hub.read<unknown>('entities').then(decodeEntitySummaries),
  ]);
  const source = resolveHub(sourceStack, peers, hub);
  const target = resolveHub(targetStack, peers, hub);
  return { source, target };
};

const readQuote = async (hub: HubAdapter, source: JourneyLeg, target: JourneyLeg) => {
  const quote = await readPocMakerQuote(hub, source.hubEntityId, target.hubEntityId, false).catch((error: unknown) => {
    if (error instanceof Error && error.message.startsWith('USDC_POC_EXECUTABLE_USDC_QUOTE_MISSING')) return null;
    throw error;
  });
  if (!quote) return null;
  const { maker, hubTimestamp } = quote;
  const { domain } = maker;
  // The committed maker order names the stacks and assets. Its optional
  // EntityProvider fields may only confirm the previously verified Hub stacks.
  if (
    maker.source.jurisdiction !== target.stackId ||
    maker.target.jurisdiction !== source.stackId ||
    domain?.sourceStackId !== target.stackId ||
    domain?.targetStackId !== source.stackId ||
    domain.sourceAssetRef !== `${target.stackId}:${target.token.tokenId}` ||
    domain.targetAssetRef !== `${source.stackId}:${source.token.tokenId}` ||
    (domain.sourceEntityProviderAddress &&
      domain.sourceEntityProviderAddress !== target.entityProviderAddress.toLowerCase()) ||
    (domain.targetEntityProviderAddress &&
      domain.targetEntityProviderAddress !== source.entityProviderAddress.toLowerCase()) ||
    !maker.routeHash ||
    !maker.expiresAt ||
    isCrossJurisdictionRouteExpired(maker, Math.max(hubTimestamp, Date.now()))
  )
    throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_MAKER_TERMS_INVALID');
  return {
    maker: { hash: maker.routeHash, expiresAt: maker.expiresAt },
    targetGross: quote.quote.effectiveWant,
    priceTicks: quote.priceTicks,
  };
};

type JourneyMarket = Awaited<ReturnType<typeof readMarket>> & NonNullable<Awaited<ReturnType<typeof readQuote>>>;

const checkedAccount = async (hub: HubAdapter, leg: JourneyLeg) => {
  const account = leg.replica.state.accounts.get(leg.hubEntityId);
  if (!account || !(await readHubAccountCommit(hub, leg.hubEntityId, leg.entityId, () => account)))
    throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_ACCOUNT_NOT_COMMITTED');
  return account;
};

const requireMakerReady = async ({ mmHealthUrl }: HostedJourneyOperator) => {
  const response = await fetch(mmHealthUrl, { signal: AbortSignal.timeout(2_000) }).catch((error: unknown) => {
    if (!(error instanceof Error)) throw error;
    throw new HostedWalletRequestError(503, 'HOSTED_JOURNEY_MM_UNAVAILABLE');
  });
  if (!response.ok) throw new HostedWalletRequestError(503, `HOSTED_JOURNEY_MM_UNAVAILABLE:${response.status}`);
  const health = requireBoundaryRecord(await response.json(), 'HOSTED_JOURNEY_MM_HEALTH_INVALID');
  if (health['ready'] !== true) throw new HostedWalletRequestError(503, 'HOSTED_JOURNEY_MM_NOT_READY');
};

const withHub = async <T>(
  operator: HostedJourneyOperator,
  read: (hub: HubAdapter) => Promise<T>,
): Promise<T> => {
  const hub = new RemoteRuntimeAdapter();
  try {
    await hub.connect({ ...operator, mode: 'remote', openTimeoutMs: 2_000, requestTimeoutMs: 4_000 });
    if (hub.authLevel !== 'inspect') throw new HostedWalletRequestError(503, 'HOSTED_JOURNEY_HUB_INSPECTION_REQUIRED');
    return await read(hub);
  } catch (error) {
    if (error instanceof RuntimeAdapterError)
      throw new HostedWalletRequestError(503, `HOSTED_JOURNEY_HUB_UNAVAILABLE:${error.code}`);
    if (
      error instanceof Error &&
      (error.message.startsWith('USDC_POC_') || error.message.startsWith('PRODUCTION_SWAP_LOAD_'))
    )
      throw new HostedWalletRequestError(409, error.message);
    throw error;
  } finally {
    hub.disconnect();
  }
};

export const readJourneyTargets = (env: RuntimeReplica, wallet: string, operator: HostedJourneyOperator) =>
  withHub(operator, async hub => {
    const legs = await readMarket(env, wallet, hub);
    const quote = await readQuote(hub, legs.source, legs.target);
    return { ...legs, targetCredit: quote?.targetGross ?? null };
  });

type HostedHubAccountLeg = Readonly<{ entityId: string; hubEntityId: string; account: AccountReplica }>;

export const readHostedJourneyHubCommits = (
  operator: HostedJourneyOperator,
  [source, target]: readonly [HostedHubAccountLeg, HostedHubAccountLeg],
) =>
  withHub(operator, async hub => {
    const [sourceCommit, targetCommit] = await Promise.all([
      readHubAccountCommit(hub, source.hubEntityId, source.entityId, () => source.account),
      readHubAccountCommit(hub, target.hubEntityId, target.entityId, () => target.account),
    ]);
    return sourceCommit && targetCommit ? { source: sourceCommit, target: targetCommit } : null;
  });

export const readJourneyMarket = (
  env: RuntimeReplica,
  wallet: string,
  operator: HostedJourneyOperator,
  validThrough: number,
) =>
  withHub(operator, async hub => {
    requireHostedCommandReady(env);
    if (!hub.commandReady)
      throw new HostedWalletRequestError(503, `HOSTED_JOURNEY_HUB_NOT_READY:${hub.commandReadyReason}`);
    const [legs] = await Promise.all([readMarket(env, wallet, hub), requireMakerReady(operator)]);
    const quote = await readQuote(hub, legs.source, legs.target);
    if (!quote) return holdJourney('USDC_POC_EXECUTABLE_USDC_QUOTE_MISSING');
    const market = { ...legs, ...quote };
    return { ...market, payout: await readPayout(env, hub, market, validThrough) };
  });

const readPayout = async (
  env: RuntimeReplica,
  hub: HubAdapter,
  { source, target, targetGross, maker }: JourneyMarket,
  validThrough: number,
) => {
  const [, account] = await Promise.all([checkedAccount(hub, source), checkedAccount(hub, target)]);
  const delta = account.state.deltas.get(target.token.tokenId);
  const userIsLeft = isLeftEntity(target.entityId, target.hubEntityId);
  const view = delta && deriveDelta(delta, userIsLeft);
  if (!view || view.peerCreditLimit !== targetGross || view.inCapacity < targetGross)
    throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_TARGET_CREDIT_INVALID');
  return requirePayoutTerms(
    account,
    userIsLeft,
    targetGross,
    readPocPayoutTimestamp(env.state.timestamp),
    Math.min(validThrough, maker.expiresAt),
  );
};
