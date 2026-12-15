#!/usr/bin/env bun

/**
 * Real-funds topology gate for `deploy-platform.sh --mainnet` (read-only, no signing, no broadcast).
 *
 * Authority: the deploy must only ever be pointed at a deployment record whose active
 * jurisdictions are real-funds chains (Ethereum 1, native TRON 728126428) with public RPC
 * endpoints and a complete, address-valid canonical stack. A local EVM (31337/31338), a valueless
 * public testnet, a self-hosted TVM or an unknown chain id never passes, so a mislabeled testnet
 * stack cannot be activated as mainnet. Counterexample: `testnet.json` names Nile (3448148188)
 * and a `/rpc` proxy; it must be rejected, never silently accepted as "pending".
 *
 * Usage: bun assert-mainnet-profile.ts <deployment-record.json>
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DEV_CHAIN_IDS, TRON_CHAIN_IDS, VALUELESS_CHAIN_IDS } from '../../../jurisdiction/adapter/chain-ids';
import { buildAttachedPlan } from '../../../node/orchestrator/j-select/operator-pair';

const REAL_FUNDS_EVM_CHAIN_ID = 1;
const REAL_FUNDS_TRON_CHAIN_ID = 728126428;
const REQUIRED_CONTRACTS = ['account', 'depository', 'entityRegistry', 'clauseEvaluator'] as const;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

type JurisdictionRecord = Readonly<{
  chainId?: unknown;
  rpc?: unknown;
  status?: unknown;
  contracts?: Readonly<Record<string, unknown>>;
}>;

const rpcProblem = (rpc: unknown): string | null => {
  if (typeof rpc !== 'string' || rpc.length === 0) return 'rpc_missing';
  if (rpc.startsWith('/')) return 'rpc_relative_proxy';
  try {
    const url = new URL(rpc);
    if (url.protocol !== 'https:') return 'rpc_not_https';
    if (LOOPBACK_HOSTS.has(url.hostname)) return 'rpc_loopback';
    return null;
  } catch {
    return 'rpc_unparseable';
  }
};

const chainProblem = (chainId: unknown): string | null => {
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId)) return 'chain_id_invalid';
  if (DEV_CHAIN_IDS.has(chainId)) return `local_dev_chain:${chainId}`;
  if (VALUELESS_CHAIN_IDS.has(chainId)) return `valueless_testnet:${chainId}`;
  if (chainId === REAL_FUNDS_EVM_CHAIN_ID || chainId === REAL_FUNDS_TRON_CHAIN_ID) return null;
  return TRON_CHAIN_IDS.has(chainId) ? `non_mainnet_tron:${chainId}` : `unknown_chain:${chainId}`;
};

const contractsProblem = (contracts: JurisdictionRecord['contracts']): string | null => {
  const missing = REQUIRED_CONTRACTS.filter(key => !EVM_ADDRESS.test(String(contracts?.[key] ?? '')));
  return missing.length > 0 ? `contracts_invalid:${missing.join('+')}` : null;
};

const problemsOf = (id: string, record: JurisdictionRecord): string[] =>
  [chainProblem(record.chainId), rpcProblem(record.rpc), contractsProblem(record.contracts)]
    .filter((problem): problem is string => problem !== null)
    .map(problem => `${id}:${problem}`);

const main = (): void => {
  const file = process.argv[2];
  if (!file) throw new Error('MAINNET_PROFILE_PATH_REQUIRED');
  const bytes = readFileSync(file);
  const parsed = JSON.parse(bytes.toString('utf8')) as { jurisdictions?: Record<string, JurisdictionRecord> };
  const entries = Object.entries(parsed.jurisdictions ?? {});
  const active = entries.filter(([, record]) => record.status === 'active');
  const problems = active.flatMap(([id, record]) => problemsOf(id, record));
  const chains = new Set(active.map(([, record]) => record.chainId));
  if (!chains.has(REAL_FUNDS_EVM_CHAIN_ID)) problems.push('missing_active_ethereum_mainnet:1');
  if (!chains.has(REAL_FUNDS_TRON_CHAIN_ID)) problems.push('missing_active_tron_mainnet:728126428');
  if (problems.length > 0) throw new Error(`DEPLOY_MAINNET_PROFILE_INVALID:${problems.join(',')}`);
  // The stack starts from these exact bytes, so a record it would refuse is refused here as well.
  const recordSha256 = createHash('sha256').update(bytes).digest('hex');
  buildAttachedPlan({ recordPath: file, recordSha256 }, {});
  console.log(`MAINNET_PROFILE_OK active=${active.map(([id]) => id).join('+')} sha256=${recordSha256}`);
};

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
