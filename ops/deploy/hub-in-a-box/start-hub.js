// Starts the same packaged node as `xlnfinance daemon`, but in the foreground: the container ends
// together with its node, and Docker starts it again.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchDaemon } from '../../../packages/npm/xlnfinance/lib/process.js';
import { ensureJurisdictionsConfig, TESTNET_PATHS } from '../../../packages/npm/xlnfinance/lib/state.js';
import packageJson from '../../../packages/npm/xlnfinance/package.json' with { type: 'json' };

if (process.env['XLN_WATCHTOWER_PRIVATE_KEY']) {
  throw new Error('XLN_HUB_FORBIDS_WATCHTOWER_PRIVATE_KEY');
}

const rpcUrl = process.env['XLN_EVM_RPC_URL'];
const tronUrl = process.env['XLN_TRON_RPC_URL']?.replace(/\/$/, '');
const relayUrl = process.env['XLN_RELAY_URL'];
const ownList = process.env['XLN_JURISDICTIONS_PATH'];
const host = process.env['XLN_HUB_HOST']?.trim() || '0.0.0.0';

const env = {};
// Behind a TLS proxy the relay of this node accepts only the address that is named as public.
if (relayUrl) Object.assign(env, { RELAY_URL: relayUrl, PUBLIC_RELAY_URL: relayUrl });
// Wallets then ask through this node, so that a key in the address of the endpoint stays private.
if (rpcUrl) Object.assign(env, { ANVIL_RPC: rpcUrl, PUBLIC_RPC: '/rpc' });

let jurisdictions;
if (ownList || tronUrl) {
  const { config, ...published } = ownList
    ? { config: JSON.parse(readFileSync(ownList, 'utf8')) }
    : await ensureJurisdictionsConfig(TESTNET_PATHS);
  const active = Object.values(config.jurisdictions).filter(({ status }) => status === 'active');
  if (tronUrl) {
    for (const network of active.filter(({ mode }) => mode === 'tron')) {
      Object.assign(network, { rpc: `${tronUrl}/jsonrpc`, tronFullHost: tronUrl, tronSolidityHost: tronUrl });
    }
  }
  if (config.jurisdictions.arrakis?.status !== 'active') {
    // The launcher starts on the chain of the XLN testnet. Without it the server starts on the primary network of the list.
    Object.assign(env, { USE_ANVIL: 'false', XLN_PREDEPLOYED_JURISDICTION_KEY: '', ANVIL_RPC: '' });
    const home = active.find(({ primary }) => primary) ?? active[0];
    if (rpcUrl && home?.mode === 'rpc') home.rpc = rpcUrl;
  }
  // The server also writes to its list, and the checkout is read-only.
  mkdirSync(TESTNET_PATHS.stateDir, { recursive: true, mode: 0o700 });
  const path = join(TESTNET_PATHS.stateDir, 'hub-jurisdictions.json');
  writeFileSync(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  jurisdictions = { ...published, config, path };
}

const node = await launchDaemon({
  version: String(packageJson.version),
  paths: TESTNET_PATHS,
  // A published port does not reach the loopback address of a container; host binding stays on loopback.
  foreground: { host, env, jurisdictions },
});

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    node.kill(signal);
  });
}
node.once('exit', code => process.exit(stopping ? 0 : code || 1));
