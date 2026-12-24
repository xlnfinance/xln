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
    'WALLET_DATA_UNREADABLE:0x1111111111111111111111111111111111111111: STORAGE_FRAME_MISSING:7',
    'RECOVERY_BUNDLE_UNREADABLE:RECOVERY_BUNDLE_VERSION_INVALID',
    'RESET_INDEXED_DB_DELETE_BLOCKED:level-js-db-default-wal',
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

test('a refused swap says what to do', () => {
  const inbound = 'CROSS_J_TARGET_INBOUND_NOT_READY:cross-1:required=2:current=1';
  for (const [raw, sentence] of [
    ['ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=52500000000:limit=50000000000',
      'The hub would owe you more than your limit of $50,000. Raise the limit or receive less.'],
    ['ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=2:risk=3:limit=2',
      'The hub would owe you more than your limit for this token. Raise the limit or receive less.'],
    [inbound, 'You cannot receive that much there yet. Raise the limit or receive less.'],
    [`CROSS_J_TARGET_READINESS_TIMEOUT:${inbound}`,
      'No order was placed. The hub on the other network has not confirmed the new limit yet. Try again in a moment.'],
    ['CROSS_J_TARGET_READINESS_TIMEOUT:RECEIVE_CAPACITY_ACCOUNT_MISSING:0x12',
      'No order was placed. The hub on the other network has not confirmed the new limit yet. Try again in a moment.'],
    ['SWAP_COMMAND_SOURCE_CAPACITY_INSUFFICIENT:required=2:available=1',
      'You do not have that much free in this account. Pay less or add money.'],
  ] as const) expect(walletErrorParts(raw)).toEqual({ sentence, details: raw });
});

test('a backup that does not open says why and what to do', () => {
  expect(walletErrorParts('RECOVERY_BUNDLE_DAMAGED').sentence)
    .toBe('This backup is damaged and does not open. Choose another copy of the file, or restore from your backup tower.');
  expect(walletErrorParts(`RECOVERY_BUNDLE_BEFORE_RESET:0x${'ab'.repeat(32)}`).sentence)
    .toBe('This backup was made before the reset of the test network. Your keys can be restored, the balances in it cannot.');
  expect(walletErrorParts('RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH:derived=0x11:encrypted=0x22').sentence)
    .toBe('This backup belongs to another wallet. Check your name, passphrase and level, or your words, or choose another file.');
});

test('a missing network fee names the coin of every network', () => {
  for (const raw of ['insufficient funds for gas * price + value', 'missing revert data (action="estimateGas", data=null)'])
    expect(walletErrorParts(raw).sentence).toContain('ETH, or TRX on Tron');
  expect(walletErrorParts('TRON_TRANSACTION_FEE_LIMIT_EXCEEDED:required=2:maximum=1').sentence).toContain('Nothing was sent');
  expect(walletErrorParts('REVEAL_WAITS_FOR_EARLIER_TRANSACTIONS').sentence).toContain('follows by itself');
});

test('a plain sentence passes unchanged; a code before or an id inside it does not hide it', () => {
  expect(walletErrorParts('Passwords do not match.')).toEqual({ sentence: 'Passwords do not match.', details: null });
  expect(walletErrorParts('WALLET_LOCAL_STATE_MISSING: Local wallet state was cleared on this browser.').sentence)
    .toBe('Local wallet state was cleared on this browser.');
  expect(walletErrorParts(`Account 0x${'12'.repeat(32)} is closed.`).sentence).toBe('Account 0x1212…1212 is closed.');
  expect(walletErrorParts('Recovery service returned an invalid response (HTTP 502).').sentence)
    .toBe('Recovery service returned an invalid response.');
});

test('every refusal of savings, loans, the credit officer and collateral has its own sentence', () => {
  const denied = ['TESTNET_ONLY', 'ACCOUNT_EPOCH_REVIEW_REQUIRED', 'DEFAULT_OR_DISPUTE', 'BORROWER_LIMIT', 'DAILY_LIMIT'];
  for (const raw of [
    ...denied.map(reason => `Credit officer denied: ${reason}`),
    'OFFICER_BUSY', 'WRONG_HUB', 'INVALID_PROOF', 'PROOF_REUSED', 'BANK_TERMS_UNAVAILABLE', 'ACCOUNT_UNAVAILABLE',
    'HUB_COMMAND_UNAVAILABLE', 'HUB_AUTHORITY_UNAVAILABLE', 'USD_RATE_UNAVAILABLE', 'CREDIT_OFFICER_UNAVAILABLE',
    'LENDING_FUND_OWNED_BALANCE_INSUFFICIENT',
    'LENDING_CREDIT_EXPOSURE_EXCEEDED:token=1:side=left:risk=2:limit=1',
    'LENDING_BANK_TERMS_UNAVAILABLE', 'LENDING_SAVINGS_RATE_NOT_APPROVED',
    'LENDING_BORROW_AUTHORIZATION_EXPIRED_OR_INVALID', 'LENDING_REPAY_COVENANT_CHANGED',
    'LENDING_FACILITY_ACCOUNT_UNAVAILABLE', 'LENDING_FACILITY_EPOCH_MISMATCH', 'LENDING_TOKEN_NOT_ENABLED:2',
    'TIMEOUT: bank facility commitment',
    'request_collateral: policyVersion 1 does not match hub policy v2',
    'request_collateral: insufficient fee capacity in token 1 (1 < 2)',
    'REBALANCE_POLICY_INVALID: token=1',
  ]) {
    const { sentence, details } = walletErrorParts(raw);
    expect(sentence, raw).not.toMatch(RAW);
    expect(sentence, raw).not.toMatch(/Something went wrong|^Credit officer denied|request_collateral|TIMEOUT/);
    expect(details).toBe(raw);
  }
});
