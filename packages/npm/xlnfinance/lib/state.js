import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import metadata from '../package.json' with { type: 'json' };

export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const PORT = process.env['XLNFINANCE_PORT'] ?? '8080';
if (!/^[1-9]\d{0,4}$/.test(PORT) || Number(PORT) > 65535) throw new Error('XLNFINANCE_PORT_INVALID');
export const ORIGIN = `http://127.0.0.1:${PORT}`;

const defaultStateDir = () => {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'xlnfinance');
  if (process.platform === 'win32') {
    const localAppData = String(process.env['LOCALAPPDATA'] || '').trim();
    if (!localAppData) throw new Error('LOCALAPPDATA is required on Windows');
    return join(localAppData, 'xlnfinance');
  }
  const xdgState = String(process.env['XDG_STATE_HOME'] || '').trim();
  return join(xdgState || join(homedir(), '.local', 'state'), 'xlnfinance');
};

const STATE_ROOT = String(process.env['XLNFINANCE_STATE_DIR'] || process.env['XLND_STATE_DIR'] || '').trim()
  || defaultStateDir();
const makePaths = (mode) => {
  const stateDir = join(STATE_ROOT, PORT === '8080' ? '' : `port-${PORT}`, mode);
  return Object.freeze({
    mode,
    stateDir,
    app: metadata.xlnDesktop ? join(PACKAGE_ROOT, '../frontend/build') : join(PACKAGE_ROOT, 'app'),
    ui: metadata.xlnDesktop ? join(PACKAGE_ROOT, '../ui/dist') : join(PACKAGE_ROOT, 'dist', 'ui'),
    server: join(PACKAGE_ROOT, 'dist', 'server.js'),
    brainvaultWorker: join(PACKAGE_ROOT, 'dist', 'brainvault-worker-native.js'),
    launcherClient: join(PACKAGE_ROOT, 'dist', 'launcher-client.js'),
    jurisdictionsTemplate: join(PACKAGE_ROOT, 'config', 'jurisdictions.json'),
    database: join(stateDir, 'db'),
    jurisdictions: join(stateDir, 'jurisdictions.json'),
    log: join(stateDir, 'xln.log'),
    pid: join(stateDir, 'daemon.json'),
    lastProgram: join(stateDir, 'last-program.json'),
    runtimeSeed: join(stateDir, 'runtime-seed'),
    authSeed: join(stateDir, 'runtime-auth-seed'),
    controlToken: join(stateDir, 'control-token'),
    brainvaultOwner: join(stateDir, 'brainvault-owner.json'),
  });
};

export const TESTNET_PATHS = makePaths('testnet');
export const DEV_PATHS = makePaths('dev');
export const PATHS = TESTNET_PATHS;
export const pathsForMode = (mode) => mode === 'dev' ? DEV_PATHS : TESTNET_PATHS;

const ensureStateDirectory = (paths = PATHS) => {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  chmodSync(paths.stateDir, 0o700);
};

/** On the disk before it is used: a power cut could otherwise leave an empty file under this name. */
const writeNewFile = (path, text) => {
  const descriptor = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(descriptor, text);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
};

const writePrivateJson = (path, value) => {
  const temporary = `${path}.${process.pid}.tmp`;
  rmSync(temporary, { force: true });
  writeNewFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
};

export const readOrCreateSecret = (path, prefix, paths = PATHS) => {
  ensureStateDirectory(paths);
  try {
    const existing = readFileSync(path, 'utf8').trim();
    if (Buffer.byteLength(existing) < 32) throw new Error(`INVALID_SECRET:${path}`);
    chmodSync(path, 0o600);
    return existing;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const value = `${prefix}:${randomBytes(32).toString('hex')}`;
  try {
    writeNewFile(path, `${value}\n`);
    return value;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    return readFileSync(path, 'utf8').trim();
  }
};

export const readDaemonMetadata = (paths = PATHS) => {
  try {
    const parsed = JSON.parse(readFileSync(paths.pid, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      pid: Number(parsed.pid),
      instanceId: String(parsed.instanceId || ''),
      version: String(parsed.version || ''),
      committedAt: Number(parsed.committedAt || 0),
      mode: String(parsed.mode || paths.mode),
      startedAt: String(parsed.startedAt || ''),
      logStart: parsed.logStart,
      ephemeralTestnet: parsed.ephemeralTestnet === true,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

export const writeDaemonMetadata = (metadata, paths = PATHS) => {
  ensureStateDirectory(paths);
  writePrivateJson(paths.pid, metadata);
};

/** The last program that worked on this store, and the words that start it. It outlives a stop and a failed update. */
export const readLastProgram = (paths) =>
  existsSync(paths.lastProgram) ? JSON.parse(readFileSync(paths.lastProgram, 'utf8')) : null;

export const writeLastProgram = (program, paths) => writePrivateJson(paths.lastProgram, program);

export const openDaemonLog = (paths = PATHS) => {
  ensureStateDirectory(paths);
  mkdirSync(dirname(paths.log), { recursive: true });
  return openSync(paths.log, 'a', 0o600);
};

const validateTestnetConfig = (config) => {
  if (!config || typeof config !== 'object' || !config.jurisdictions || typeof config.jurisdictions !== 'object') {
    throw new Error('XLNFINANCE_TESTNET_CONFIG_INVALID');
  }
  const arrakis = config.jurisdictions.arrakis;
  if (!arrakis || Number(arrakis.chainId) !== 31337 || arrakis.status !== 'active') {
    throw new Error('XLNFINANCE_TESTNET_ARRAKIS_INVALID');
  }
  for (const field of ['account', 'depository', 'entityRegistry', 'clauseEvaluator']) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(arrakis.contracts?.[field] || ''))) {
      throw new Error(`XLNFINANCE_TESTNET_CONTRACT_INVALID:${field}`);
    }
  }
};

const absolutizeRpcUrls = (config, origin) => {
  delete config.ephemeralTestnet;
  for (const jurisdiction of Object.values(config.jurisdictions)) {
    if (!jurisdiction || typeof jurisdiction !== 'object') continue;
    for (const field of ['rpc', 'tronFullHost', 'tronSolidityHost', 'tronEventServer']) {
      if (typeof jurisdiction[field] === 'string' && jurisdiction[field].trim()) {
        jurisdiction[field] = new URL(jurisdiction[field], origin).toString();
      }
    }
  }
  return config;
};

export const ensureJurisdictionsConfig = async (paths = PATHS) => {
  ensureStateDirectory(paths);
  if (paths.mode === 'testnet') {
    try {
      const response = await fetch('https://xln.finance/api/jurisdictions', {
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP_${response.status}`);
      const published = await response.json();
      // Only the server knows whether its network carries value. The saved copy does not say it.
      const ephemeralTestnet = published?.ephemeralTestnet === true;
      const config = absolutizeRpcUrls(published, 'https://xln.finance/');
      validateTestnetConfig(config);
      writePrivateJson(paths.jurisdictions, config);
      return { path: paths.jurisdictions, source: 'https://xln.finance/api/jurisdictions', config, ephemeralTestnet };
    } catch (error) {
      if (!existsSync(paths.jurisdictions)) throw error;
      const config = JSON.parse(readFileSync(paths.jurisdictions, 'utf8'));
      validateTestnetConfig(config);
      return { path: paths.jurisdictions, source: 'cached xln.finance config', config, warning: String(error) };
    }
  }
  if (!existsSync(paths.jurisdictionsTemplate)) {
    throw new Error(`XLNFINANCE_JURISDICTIONS_TEMPLATE_MISSING:${paths.jurisdictionsTemplate}`);
  }
  const config = JSON.parse(readFileSync(paths.jurisdictionsTemplate, 'utf8'));
  writePrivateJson(paths.jurisdictions, config);
  return { path: paths.jurisdictions, source: 'bundled local dev config', config };
};
