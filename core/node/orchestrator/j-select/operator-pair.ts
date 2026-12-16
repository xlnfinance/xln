import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeJurisdictionsData } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { DEV_CHAIN_IDS } from '../../../jurisdiction/adapter/chain-ids';
import { parseShardJurisdictions } from './jurisdictions';

const requireEndpoint = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error(code);
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.hash) {
    throw new Error(code);
  }
  return url.href;
};

export const readOperatorPair = (bytes: Uint8Array, expectedSha256?: string) => {
  const recordSha256 = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha256 !== undefined && recordSha256 !== expectedSha256) {
    throw new Error('ATTACHED_HUB_RECORD_CHANGED_SINCE_PREFLIGHT');
  }
  const recordText = Buffer.from(bytes).toString('utf8');
  const entries = Object.entries(parseShardJurisdictions(recordText, 'PREFLIGHT_RECORD_INVALID').jurisdictions ?? {})
    .filter(([, entry]) => entry['status'] === 'active');
  const primary = entries.find(([, entry]) => entry.mode === 'rpc');
  const native = entries.find(([, entry]) => entry.mode === 'tron');
  if (entries.length !== 2 || !primary || !native) throw new Error('PREFLIGHT_ACTIVE_PAIR_REQUIRED');
  return {
    recordSha256, recordText,
    primaryKey: primary[0], nativeKey: native[0],
    evmRpc: requireEndpoint(primary[1].rpc, 'PREFLIGHT_EVM_RPC_REQUIRED'),
    nativeRpc: requireEndpoint(native[1].rpc, 'PREFLIGHT_TRON_RPC_REQUIRED'),
    tronFullHost: requireEndpoint(native[1].tronFullHost, 'PREFLIGHT_TRON_FULL_HOST_REQUIRED'),
    tronSolidityHost: requireEndpoint(native[1].tronSolidityHost, 'PREFLIGHT_TRON_SOLIDITY_HOST_REQUIRED'),
  };
};

export type AttachedRecord = Readonly<{ recordPath: string; recordSha256: string }>;

/**
 * An attached deployment holds real funds on chains it does not own. Each of
 * these switches resets or skips saved state, invents money, or replaces the
 * pinned chains, so a process that carries one must not start.
 */
const FORBIDDEN_SWITCHES = [
  'USE_ANVIL', 'XLN_LOCAL_SIMULATION', 'XLN_EPHEMERAL_TESTNET', 'XLN_USE_PREDEPLOYED_ADDRESSES',
  'XLN_PUBLIC_FAUCET', 'XLN_AUTO_PROVISION_EXTERNAL_FAUCET', 'XLN_CREDIT_OFFICER_TESTNET',
  'XLN_MESH_RESET_ALLOWED', 'XLN_MESH_DEFER_INITIAL_RESET', 'XLN_MESH_PRIMARY_JURISDICTION_ONLY',
  'XLN_DISABLE_RUNTIME_RESTORE', 'XLN_MARKET_MAKER_DISABLE_RESTORE', 'XLN_ALLOW_UNSAFE_RPC_PROXY',
  'XLN_HLT_AUTHORITY_EVIDENCE', 'XLN_HLT_NATIVE_H1',
] as const;
const FORBIDDEN_VALUES = [
  'JADAPTER_DEV_PRIVATE_KEY', 'ANVIL_MNEMONIC', 'XLN_MESH_ROOT_SEED', 'XLN_MESH_RESET_TOKEN', 'RPC_TRON',
  ...Array.from({ length: 8 }, (_, index) => index === 0 ? 'ANVIL_RPC' : `ANVIL_RPC${index + 1}`),
] as const;

const refuseTestnetEnvironment = (source: NodeJS.ProcessEnv): void => {
  for (const key of FORBIDDEN_SWITCHES) {
    const value = source[key]?.trim();
    if (value && value !== 'false' && value !== '0') throw new Error(`ATTACHED_FORBIDDEN_ENV:${key}`);
  }
  for (const key of FORBIDDEN_VALUES) {
    if (source[key]?.trim()) throw new Error(`ATTACHED_FORBIDDEN_ENV:${key}`);
  }
};

export const buildAttachedPlan = (record: AttachedRecord, source: NodeJS.ProcessEnv) => {
  if (!/^[0-9a-f]{64}$/.test(record.recordSha256)) throw new Error('ATTACHED_RECORD_SHA256_REQUIRED');
  refuseTestnetEnvironment(source);
  const recordPath = resolve(record.recordPath);
  const pair = readOperatorPair(readFileSync(recordPath), record.recordSha256);
  // Read-only chain preflight accepts minimal binding records. The stack also
  // consumes the full runtime registry; validate its own schema for this plan.
  const { jurisdictions, defaults } = decodeJurisdictionsData(JSON.parse(pair.recordText));
  // Every wallet reads this policy from the served record; without it payments stay paused after sign-up.
  if (!defaults.rebalancePolicyUsd) throw new Error('ATTACHED_REBALANCE_POLICY_REQUIRED');
  const primary = jurisdictions[pair.primaryKey];
  const native = jurisdictions[pair.nativeKey];
  if (!primary || !native || primary.name === native.name || !primary.entityRegistryDeploymentBlock || !native.entityRegistryDeploymentBlock) {
    throw new Error('ATTACHED_RUNTIME_JURISDICTION_INVALID');
  }
  for (const { chainId } of [primary, native]) {
    if (DEV_CHAIN_IDS.has(Number(chainId))) throw new Error(`ATTACHED_DEV_CHAIN_FORBIDDEN:${chainId}`);
  }
  return {
    argv: ['--rpc-url', primary.rpc, '--rpc2-url', native.rpc],
    primary, native,
    attachExisting: { primaryKey: pair.primaryKey, nativeKey: pair.nativeKey, recordText: pair.recordText },
    env: {
      XLN_JURISDICTIONS_PATH: recordPath, XLN_JURISDICTIONS_SHA256: record.recordSha256,
      XLN_ATTACHED_PRIMARY_KEY: pair.primaryKey, XLN_ATTACHED_PRIMARY_CHAIN_ID: String(primary.chainId),
      XLN_ATTACHED_NATIVE_KEY: pair.nativeKey, XLN_ATTACHED_NATIVE_CHAIN_ID: String(native.chainId),
      XLN_AUTO_PROVISION_EXTERNAL_FAUCET: '0', XLN_MESH_PRESERVE_STATE_ON_RESET: '1',
      // Storage refuses its unsafe write and verification overrides only in production.
      NODE_ENV: 'production',
    },
  };
};

export type AttachedPlan = ReturnType<typeof buildAttachedPlan>;
