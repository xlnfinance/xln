import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeJurisdictionsData } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';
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

export type AttachedHubRecord = Readonly<{ recordPath: string; recordSha256: string }>;

export const buildAttachedHubJurisdictionPlan = (record: AttachedHubRecord, source: NodeJS.ProcessEnv) => {
  if (!/^[0-9a-f]{64}$/.test(record.recordSha256)) throw new Error('ATTACHED_H1_SHA256_REQUIRED');
  const recordPath = resolve(record.recordPath);
  const pair = readOperatorPair(readFileSync(recordPath), record.recordSha256);
  // Read-only chain preflight accepts minimal binding records. A Hub also
  // consumes the full runtime registry; validate its own schema for this plan.
  const { jurisdictions } = decodeJurisdictionsData(JSON.parse(pair.recordText));
  const primary = jurisdictions[pair.primaryKey];
  const native = jurisdictions[pair.nativeKey];
  if (!primary || !native || primary.name === native.name || !primary.entityRegistryDeploymentBlock || !native.entityRegistryDeploymentBlock) {
    throw new Error('ATTACHED_H1_RUNTIME_JURISDICTION_INVALID');
  }
  const simFlags = ['USE_ANVIL', 'XLN_LOCAL_SIMULATION', 'XLN_PUBLIC_FAUCET', 'XLN_USE_PREDEPLOYED_ADDRESSES'];
  for (const key of simFlags) {
    const value = source[key]?.trim();
    if (value && value !== 'false' && value !== '0') throw new Error(`ATTACHED_HUB_FORBIDDEN_ENV:${key}`);
  }
  const rpcOverrides = ['RPC_TRON', ...Array.from({ length: 8 }, (_, i) => i === 0 ? 'ANVIL_RPC' : `ANVIL_RPC${i + 1}`)];
  for (const key of rpcOverrides) {
    if (source[key]?.trim()) throw new Error(`ATTACHED_HUB_FORBIDDEN_ENV:${key}`);
  }
  const primaryOnly = source['XLN_MESH_PRIMARY_JURISDICTION_ONLY']?.trim();
  if (primaryOnly && primaryOnly !== '0') throw new Error('ATTACHED_HUB_PRIMARY_ONLY_FORBIDDEN');
  return {
    argv: ['--rpc-url', primary.rpc, '--rpc2-url', native.rpc],
    env: {
      XLN_JURISDICTIONS_PATH: recordPath, XLN_JURISDICTIONS_SHA256: record.recordSha256,
      XLN_ATTACHED_PRIMARY_KEY: pair.primaryKey, XLN_ATTACHED_PRIMARY_CHAIN_ID: String(primary.chainId),
      XLN_ATTACHED_NATIVE_KEY: pair.nativeKey, XLN_ATTACHED_NATIVE_CHAIN_ID: String(native.chainId),
      XLN_AUTO_PROVISION_EXTERNAL_FAUCET: '0',
    },
  };
};

export type AttachedHubPlan = ReturnType<typeof buildAttachedHubJurisdictionPlan>;

export const planAttachedH1 = (args: string[], source: NodeJS.ProcessEnv) => {
  const [mode, path, digestFlag, digest] = args;
  if (args.length !== 4 || mode !== '--plan-attached-h1' || !path || path.startsWith('-') ||
      digestFlag !== '--record-sha256' || !digest) throw new Error('ATTACHED_H1_PLAN_EXPECTED_RECORD_AND_SHA256');
  const plan = buildAttachedHubJurisdictionPlan({ recordPath: path, recordSha256: digest }, source);
  // RPC paths and query strings may contain operator credentials.
  return { activation: 'not_started', jurisdictionArgvOrigins: plan.argv.map((arg, i) => i % 2 ? new URL(arg).origin : arg),
    jurisdictionEnv: plan.env };
};
