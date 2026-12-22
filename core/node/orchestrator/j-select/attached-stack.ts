import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { HUB_NAMES } from '../../../config/constants';
import { createMarketMakerIdentityResolver } from '../market-maker/identity-resolver';
import { readMeshSeedOverrides } from '../mesh/mesh-seeds';
import { buildWatchtowerEnv } from '../process/spawn/watchtower';
import { revealWalletOf } from '../../watchtower/reveal-port/wallet';
import { buildAttachedPlan } from './operator-pair';

const SEED_VARIABLES = ['XLN_MESH_RUNTIME_SEEDS_JSON', 'XLN_MESH_RADAPTER_AUTH_SEEDS_JSON'] as const;

/**
 * Every process that can sign owns its own secret. One shared or derived seed
 * would turn the loss of one key into the loss of every hub, so a missing or
 * repeated one stops the start instead of falling back to a root seed.
 */
export const requireAttachedSeeds = (source: NodeJS.ProcessEnv): ((name: string) => string) => {
  const seen = new Set<string>();
  const runtimeSeeds = new Map<string, string>();
  for (const variable of SEED_VARIABLES) {
    const seeds = readMeshSeedOverrides(source[variable], variable);
    for (const name of [...HUB_NAMES, 'MM']) {
      const seed = seeds[name];
      if (!seed || seed.length < 32) throw new Error(`ATTACHED_SEED_REQUIRED:${variable}:${name}`);
      if (seen.has(seed)) throw new Error(`ATTACHED_SEED_REUSED:${variable}:${name}`);
      seen.add(seed);
      if (variable === 'XLN_MESH_RUNTIME_SEEDS_JSON') runtimeSeeds.set(name, seed);
    }
  }
  return name => {
    const seed = runtimeSeeds.get(name);
    if (!seed) throw new Error(`ATTACHED_SEED_REQUIRED:XLN_MESH_RUNTIME_SEEDS_JSON:${name}`);
    return seed;
  };
};

/**
 * A missing root usually means an unmounted disk: creating it would open empty
 * hubs beside accounts that still hold money. A testnet root always carries
 * its own jurisdictions file.
 */
export const requireAttachedStateRoot = (dbRoot: string): void => {
  if (!existsSync(dbRoot)) throw new Error(`ATTACHED_STATE_ROOT_MISSING:${dbRoot}`);
  if (existsSync(join(dbRoot, 'jurisdictions.json'))) throw new Error(`ATTACHED_STATE_ROOT_IS_TESTNET:${dbRoot}`);
};

/**
 * What one attached start would bind and which accounts the operator must fund
 * first. It opens no connection and no store; `env` receives the pinned record
 * because jurisdiction lookups read it from there.
 */
export const planAttachedStack = async (args: readonly string[], env: NodeJS.ProcessEnv) => {
  const [mode, recordPath, digestFlag, recordSha256] = args;
  if (args.length !== 4 || mode !== '--plan-attached' || !recordPath || recordPath.startsWith('-') ||
      digestFlag !== '--record-sha256' || !recordSha256) throw new Error('ATTACHED_PLAN_EXPECTED_RECORD_AND_SHA256');
  const plan = buildAttachedPlan({ recordPath, recordSha256 }, env);
  const runtimeSeed = requireAttachedSeeds(env);
  const { XLN_WATCHTOWER_PRIVATE_KEY: towerKey = '' } = buildWatchtowerEnv({ plan, dbRoot: '/', publicOrigin: 'https://plan.invalid' }, env);
  const tower = new Wallet(towerKey);
  Object.assign(env, plan.env);
  const { getHubIdentities, getMarketMakerIdentities } = createMarketMakerIdentityResolver({
    args: { host: '127.0.0.1', rpcUrl: plan.primary.rpc, rpcUrls: { 1: plan.primary.rpc, 2: plan.native.rpc } },
    marketMakerChild: { apiPort: 1, name: 'MM', seed: runtimeSeed('MM'), signerLabel: 'mm-1' },
    hubChildren: HUB_NAMES.map(name => ({ name, seed: runtimeSeed(name), signerLabel: `${name.toLowerCase()}-hub` })),
  });
  const { TronWeb } = await import('tronweb');
  const tronAddress = (address: string): string => TronWeb.address.fromHex(`41${address.slice(2)}`);
  const payer = ({ address }: Wallet) => ({ address: address.toLowerCase(), tronAddress: tronAddress(address) });
  // RPC paths and query strings may contain operator credentials.
  return {
    activation: 'not_started',
    jurisdictionArgvOrigins: plan.argv.map((arg, index) => index % 2 ? new URL(arg).origin : arg),
    jurisdictionEnv: plan.env,
    // A hub starts only after each of its entities holds a reserve of every listed token.
    // Signers and both wallets of the tower pay chain fees, so they also need native coin.
    accounts: [...getHubIdentities(), ...getMarketMakerIdentities()].map(account => account.chainId === Number(plan.native.chainId)
      ? { ...account, signerTronAddress: tronAddress(account.signerId) } : account),
    watchtower: payer(tower),
    watchtowerRevealWallet: payer(revealWalletOf(tower)),
  };
};
