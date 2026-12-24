import { readFileSync } from 'node:fs';

import { isProcessAlive } from './process.js';
import { ORIGIN, PORT } from './state.js';

const STATUS_URL = ORIGIN + '/api/local-pairing/status';
const ISSUE_URL = ORIGIN + '/api/local-pairing/issue';

const sleep = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds));

const responseJson = async (response) => {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(payload.error || `HTTP_${response.status}`));
  return payload;
};

/**
 * Only a refused connection proves that nothing runs on the port. A node with much work accepts it and answers
 * late, and must not be taken for a stopped one: a second node would then take over its record.
 */
const askPort = async (url) => {
  try {
    // Windows needs about two seconds to refuse.
    return await fetch(url, { signal: AbortSignal.timeout(5_000), redirect: 'manual', cache: 'no-store' });
  } catch (error) {
    return ['ConnectionRefused', 'ECONNREFUSED'].includes(error?.code) ? 'closed' : 'busy';
  }
};

const daemonStatus = async () => {
  const response = await askPort(STATUS_URL);
  if (typeof response === 'string') return response;
  return response.ok ? response.json().catch(() => null) : null;
};

/** What the program on the port says about itself, or null without a node there. */
export const readDaemonStatus = async () => {
  const status = await daemonStatus();
  if (status === 'busy') {
    throw new Error(`The program on port ${PORT} does not answer in time. It can be your xln node with much work. `
      + 'Nothing was changed. Run the same command again in a minute.');
  }
  return status === 'closed' ? null : status;
};

export const assertLauncherPortAvailable = async () => {
  if (await askPort(ORIGIN) !== 'closed') throw new Error(`PORT_${PORT}_IS_NOT_XLNFINANCE`);
};

export const waitForDaemon = async (pid, timeoutMs = 120_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await daemonStatus();
    if (status?.ok && status.ready) return status;
    if (!isProcessAlive(pid)) throw new Error('XLN_DAEMON_EXITED: The node ended while it was starting.');
    await sleep(250);
  }
  throw new Error(`XLN_DAEMON_START_TIMEOUT:${timeoutMs}`);
};

/** The node closes its port last, at most 20 seconds after the stop signal (SHUTDOWN_HARD_DEADLINE_MS). */
export const waitForDaemonStop = async (timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await daemonStatus() === 'closed') return;
    await sleep(100);
  }
  throw new Error(`XLN_DAEMON_STOP_TIMEOUT:${timeoutMs}`);
};

/** The node checks its contracts on this server before it opens its Accounts. */
export const testnetChainAnswers = async (paths) => {
  const { jurisdictions } = JSON.parse(readFileSync(paths.jurisdictions, 'utf8'));
  try {
    const response = await fetch(jurisdictions.arrakis.rpc, {
      method: 'POST',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      headers: { 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
    });
    return response.ok && typeof (await response.json()).result === 'string';
  } catch {
    return false;
  }
};

export const issueBrowserPairing = async (controlToken) => {
  const response = await fetch(ISSUE_URL, {
    method: 'POST',
    cache: 'no-store',
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${controlToken}` },
  });
  const payload = await responseJson(response);
  const pairingToken = String(payload.pairingToken || '').trim();
  if (!pairingToken) throw new Error('LOCAL_PAIRING_TOKEN_MISSING_FROM_DAEMON');
  return pairingToken;
};

export const consumeCliPairing = async (controlToken) => {
  const pairingToken = await issueBrowserPairing(controlToken);
  const response = await fetch(ORIGIN + '/api/local-pairing/consume', {
    method: 'POST',
    cache: 'no-store',
    signal: AbortSignal.timeout(5_000),
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ pairingToken }),
  });
  const payload = await responseJson(response);
  const entry = payload?.manifest?.entries?.[0];
  const wsUrl = String(entry?.wsUrl || '').trim();
  const token = String(entry?.token || '').trim();
  if (!wsUrl || !token) throw new Error('XLNFINANCE_CLI_PAIRING_MANIFEST_INVALID');
  return { wsUrl, token };
};
