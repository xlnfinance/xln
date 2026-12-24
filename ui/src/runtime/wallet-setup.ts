import { sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import {
  HUB_OPENING_CREDIT_USD,
  NON_OPERATOR_HUB_OPENING_CREDIT_USD,
  hydrateJurisdictionPolicyDefaults,
  readSavedCollateralPolicy,
  type SavedCollateralPolicy,
} from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { firstTestnetOpenKey } from '@xln/frontend/lib/utils/control/resetBrowserData';
import type { Stack, StackHub } from './hosted';

export type CollateralChoice = Pick<SavedCollateralPolicy, 'mode' | 'softLimitUsd' | 'hardLimitUsd' | 'maxFeeUsd'>;

/** Everything a person decides before a new wallet opens anything. The wallet opens no Account outside this choice. */
export type WalletSetup = {
  /** The public name other people see. */
  name: string;
  /** Hub Entities to open Accounts with, on every chosen network. Empty means: later, by hand. */
  hubIds: readonly string[];
  collateral: CollateralChoice;
  /** Keys of the networks where the wallet starts. Any other one opens later, from the list of networks. */
  networks: readonly string[];
};

/** The form as the person left it. A field they have not touched shows what the form suggests. */
export type SetupAnswers = {
  suggestedName: string;
  name: string;
  hubs?: ReadonlySet<string>;
  networks?: ReadonlySet<string>;
  collateral?: CollateralChoice;
  accepted?: boolean;
};

/**
 * Clearing the state of a replaced network keeps a saved wallet with its keys, so its next start is empty, like the start
 * of a new wallet. A testnet clears by itself, a network with real money only when its owner says so. The other saved
 * wallets do not wait for the network here, and without a network a wallet opens only from its own state.
 */
export const startsEmpty = async (vaultId: string, network: () => Stack | null | Promise<Stack | null>): Promise<boolean> =>
  localStorage.getItem(firstTestnetOpenKey(vaultId)) === '1' && (await network()) !== null;

/** One hub as a person sees it. The site's own hub runs one Entity per network under one name; `hubs` has them home network first. */
export type HubChoice = { key: string; name: string; operator: boolean; hubs: [StackHub, ...StackHub[]] };

export function hubChoices(stack: Stack): HubChoice[] {
  const choices = new Map<string, HubChoice>();
  for (const chain of stack.jurisdictions) {
    for (const hub of stack.hubs) {
      if (!sameJurisdictionIdentity(hub, chain)) continue;
      // Anyone can call a hub "H1". Only names given by this site join Entities of different networks.
      const key = hub.operator ? `site:${hub.name}` : hub.entityId;
      const choice = choices.get(key);
      if (choice) choice.hubs.push(hub);
      else choices.set(key, { key, name: hub.name, operator: hub.operator, hubs: [hub] });
    }
  }
  return [...choices.values()].sort((left, right) => Number(right.operator) - Number(left.operator) || left.name.localeCompare(right.name));
}

/** A wallet follows every network that it opens, so a site with a thousand of them must not start it on all. */
const FIRST_NETWORKS = 3;
export const suggestedNetworks = (stack: Pick<Stack, 'jurisdictions'>): string[] =>
  stack.jurisdictions.slice(0, FIRST_NETWORKS).map(chain => chain.key);

export const hubOnline = (choice: HubChoice): boolean => choice.hubs.some(hub => hub.online);

/** The fee that the hub published for its home network, or that it published none. */
export const hubFeeText = (choice: HubChoice): string => {
  const fee = (choice.hubs.find(hub => hub.online) ?? choice.hubs[0])?.routingFeePPM;
  return fee === undefined ? 'Fee not published' : `${fee / 10_000}% per payment`;
};

/** The hub that the form marks first. A stranger's hub is never marked for the person. */
export const suggestedHub = (choices: readonly HubChoice[]): HubChoice | undefined => {
  const own = choices.filter(choice => choice.operator && hubOnline(choice));
  return own.find(choice => choice.hubs.some(hub => hub.routing?.recommended)) ?? own[0];
};

/** How much a hub may owe a new wallet in one Account. A hub that only named itself may owe less. */
export const openingCreditUsd = ({ operator }: Pick<StackHub, 'operator'>): number =>
  operator ? HUB_OPENING_CREDIT_USD : NON_OPERATOR_HUB_OPENING_CREDIT_USD;

const chosenPlaces = (stack: Stack, hubs: ReadonlySet<string>, networks: ReadonlySet<string>) =>
  hubChoices(stack).filter(choice => hubs.has(choice.key) && hubOnline(choice)).flatMap(choice =>
    stack.jurisdictions.filter(chain => networks.has(chain.key)).map(chain => ({
      choice, chain, hub: choice.hubs.find(hub => sameJurisdictionIdentity(hub, chain)),
    })));

/** One Account per chosen hub and network. An offline hub cannot answer, so it is left out. */
export const chosenHubIds = (stack: Stack, hubs: ReadonlySet<string>, networks: ReadonlySet<string>): string[] =>
  chosenPlaces(stack, hubs, networks).flatMap(({ hub }) => (hub?.online ? [hub.entityId] : []));

/** The chosen places that get no Account now, in words. */
export const missingAccounts = (stack: Stack, hubs: ReadonlySet<string>, networks: ReadonlySet<string>): string[] =>
  chosenPlaces(stack, hubs, networks).flatMap(({ choice, chain, hub }) =>
    hub?.online ? [] : [`${choice.name} is ${hub ? 'offline' : 'not'} on ${chain.name}, so no account opens there.`]);

/**
 * The policy also signs a hard limit. Its only effect in the engine: equal to the first limit it means "by hand".
 * So nobody is asked for it, and it stays above whatever first limit the person types.
 */
export const keepProtection = (collateral: CollateralChoice): CollateralChoice =>
  ({ ...collateral, hardLimitUsd: Math.max(collateral.hardLimitUsd, collateral.softLimitUsd + 1) });

/** Protection starts switched on. Its limits are the last ones used on this device, else what the network publishes. */
export async function suggestedCollateral(stack: Stack): Promise<CollateralChoice> {
  await hydrateJurisdictionPolicyDefaults(stack.jurisdiction.name, undefined, stack.jurisdictionsPayload);
  const { softLimitUsd, hardLimitUsd, maxFeeUsd } = readSavedCollateralPolicy();
  return keepProtection({ mode: 'autopilot', softLimitUsd, hardLimitUsd, maxFeeUsd });
}

/** Why the form cannot be sent yet, or null. */
export function setupProblem(name: string, collateral: CollateralChoice): string | null {
  const length = name.trim().length;
  if (length < 2) return 'Enter a name of at least 2 characters.';
  if (length > 32) return 'Use at most 32 characters for the name.';
  if (collateral.mode === 'manual') return null;
  // A zero fee would switch the protection off without a word.
  const valid = [collateral.softLimitUsd, collateral.maxFeeUsd].every(value => Number.isSafeInteger(value) && value >= 1);
  return valid ? null : 'Enter both limits in whole dollars, at least $1.';
}

/** The native apps have no such form yet: they open the marked hub under the name they were given. */
export async function suggestedSetup(stack: Stack, name: string): Promise<WalletSetup> {
  const first = suggestedHub(hubChoices(stack));
  const networks = suggestedNetworks(stack);
  return {
    name,
    networks,
    hubIds: chosenHubIds(stack, new Set(first ? [first.key] : []), new Set(networks)),
    collateral: await suggestedCollateral(stack),
  };
}
