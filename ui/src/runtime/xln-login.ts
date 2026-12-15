import { Wallet } from 'ethers';
import {
  parseXlnLoginLink,
  readDestination,
  xlnLoginMessage,
  type XlnLoginDecision,
  type XlnLoginRequest,
} from '../../../custody/login/xln-login-message';
import { getEmbeddedEnv } from './adapter';
import { derivePrivateKey } from './keys';
import { useApp } from './store';

async function send(bridge: string, path: 'request' | 'decision', body: object, signal: AbortSignal) {
  const response = await fetch(`${bridge}/api/login/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal,
    body: JSON.stringify(body),
  });
  if (response.status === 410) throw new Error('Login request expired. Start again on XLN Bridge.');
  if (response.status === 409) throw new Error('This login request has already been answered.');
  if (!response.ok) throw new Error('XLN Bridge could not verify this request. Start again on the bridge.');
  const result: unknown = await response.json();
  if (!result || typeof result !== 'object') throw new Error('Invalid reply from XLN Bridge.');
  return result as Record<string, unknown>;
}

export async function loadBridgeRequest(hash: string, signal: AbortSignal): Promise<XlnLoginRequest> {
  const walletOrigin = window.location.origin;
  const { bridge, id } = parseXlnLoginLink(hash, walletOrigin, import.meta.env['VITE_XLN_BRIDGE_ORIGIN'] || undefined);
  const data = await send(bridge, 'request', { id }, signal);
  const { expiresAt } = data;
  const destination = data['destination'] === undefined ? undefined : readDestination(data['destination']);
  if (
    data['origin'] !== bridge ||
    data['walletOrigin'] !== walletOrigin ||
    data['id'] !== id ||
    typeof expiresAt !== 'number' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Date.now() ||
    expiresAt > Date.now() + 5 * 60_000
  ) {
    throw new Error('Check your device time and request a new login on XLN Bridge.');
  }
  return { origin: bridge, walletOrigin, id, expiresAt, ...(destination ? { destination } : {}) };
}

/** Returns the one-time code that finishes an approved login in the browser that started it. */
export async function answerBridgeRequest(
  request: XlnLoginRequest,
  runtimeId: string,
  decision: XlnLoginDecision,
  signal: AbortSignal,
  recipient?: string,
): Promise<string | null> {
  const env = getEmbeddedEnv();
  const state = useApp.getState();
  const vault = state.activeVaultId;
  const seed = vault && state.sessionSeeds[vault];
  if (!env || !seed || vault !== runtimeId || env.runtimeId?.toLowerCase() !== runtimeId) {
    throw new Error('Unlock the selected XLN wallet on this device.');
  }
  const signer = new Wallet(derivePrivateKey(seed, 0));
  if (signer.address.toLowerCase() !== runtimeId) throw new Error('The active wallet changed. Start again.');
  const entityId = decision === 'approved' && !request.destination ? recipient : undefined;
  const signature = await signer.signMessage(xlnLoginMessage(request, runtimeId, decision, entityId));
  const current = useApp.getState();
  if (
    current.activeEntityId?.toLowerCase() !== recipient ||
    current.activeVaultId !== vault ||
    current.sessionSeeds[vault] !== seed ||
    getEmbeddedEnv() !== env
  ) {
    throw new Error('The active wallet changed. Start again.');
  }
  if (Date.now() >= request.expiresAt) throw new Error('Login request expired. Start again on XLN Bridge.');
  const body = { id: request.id, runtimeId, decision, signature, entityId };
  const result = await send(request.origin, 'decision', body, signal);
  if (result['status'] !== decision) throw new Error('The bridge did not confirm this decision.');
  if (decision === 'denied' || request.destination) return null;
  const { code } = result;
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new Error('Invalid reply from XLN Bridge.');
  return code;
}
