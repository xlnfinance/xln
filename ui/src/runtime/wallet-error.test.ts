import { expect, test } from 'bun:test';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';

const RAW = /[A-Z]+_[A-Z]+|[{}]|0x[0-9a-fA-F]{10,}|HTTP|=/;

test('no raw code, JSON, hex or status reaches the sentence, and the exact diagnostic stays in the details', () => {
  const calldata = `0x${'ab'.repeat(300)}`;
  for (const raw of [
    'RUNTIME_QUIESCE_FAILED:p2p:x {"type":"observeJRange","data":{"from":1}}',
    `missing revert data (action="estimateGas", data=null, transaction={ "data": "${calldata}" }, code=CALL_EXCEPTION)`,
    'STORAGE_SCHEMA_MISMATCH:stored=12:current=14:boundary=runtime',
    'http://127.0.0.1:9100: WATCHTOWER_PROXY_FAILED',
    'BACKUP_TOWER_UNREACHABLE:TypeError: Failed to fetch',
    'could not detect network (event="noNetwork", code=NETWORK_ERROR)',
    'HTTP 503',
    '{"ok":false,"error":"x"}',
  ]) {
    const { sentence, details } = walletErrorParts(raw);
    expect(sentence, raw).not.toMatch(RAW);
    expect(sentence.split(' ').length, raw).toBeGreaterThan(3);
    expect(details).toBe(raw);
  }
});

test('a plain sentence passes unchanged; a code before or an id inside it does not hide it', () => {
  expect(walletErrorParts('Passwords do not match.')).toEqual({ sentence: 'Passwords do not match.', details: null });
  expect(walletErrorParts('WALLET_LOCAL_STATE_MISSING: Local wallet state was cleared on this browser.').sentence)
    .toBe('Local wallet state was cleared on this browser.');
  expect(walletErrorParts(`Account 0x${'12'.repeat(32)} is closed.`).sentence).toBe('Account 0x1212…1212 is closed.');
  expect(walletErrorParts('Recovery service returned an invalid response (HTTP 502).').sentence)
    .toBe('Recovery service returned an invalid response.');
});
