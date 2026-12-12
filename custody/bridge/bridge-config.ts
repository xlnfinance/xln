import { NATIVE_ASSETS } from './markets';

export type BridgeConfig = {
  mode: 'simulation' | 'custody';
  dbPath: string;
  enabled: string[];
  socket?: string;
};
export function bridgeConfig(env: Record<string, string | undefined> = process.env): BridgeConfig {
  const mode = env['BRIDGE_MODE'] ?? 'custody';
  if (mode === 'simulation') {
    if (env['BRIDGE_NATIVE_SOCKET'] || env['BRIDGE_NATIVE_ASSETS'] || env['BRIDGE_MM_RUNTIME'])
      throw new Error('SIMULATION_MUST_BE_ISOLATED');
    return {
      mode,
      dbPath: env['BRIDGE_SIM_DB'] || './db-tmp/bridge-simulation.sqlite',
      enabled: NATIVE_ASSETS.map(asset => asset.symbol),
    };
  }
  if (mode !== 'custody') throw new Error('INVALID_BRIDGE_MODE');
  const socket = env['BRIDGE_NATIVE_SOCKET'];
  const enabled = (env['BRIDGE_NATIVE_ASSETS'] || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (
    enabled.some(symbol => !NATIVE_ASSETS.some(asset => asset.symbol === symbol)) ||
    new Set(enabled).size !== enabled.length
  )
    throw new Error('INVALID_NATIVE_ASSETS');
  if (enabled.length && !socket?.startsWith('/')) throw new Error('BRIDGE_NATIVE_SOCKET_REQUIRED');
  return { mode, dbPath: env['CUSTODY_DB_PATH'] || './db-tmp/custody.sqlite', enabled, ...(socket ? { socket } : {}) };
}
