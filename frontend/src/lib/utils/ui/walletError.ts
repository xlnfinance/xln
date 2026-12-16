const explanations: Array<[string, string]> = [
  ['ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED', 'This account has reached its dispute gas budget. Wait for pending payments to finish or close swap orders before adding more obligations, or use another account. The limit keeps newly signed proofs within the 5 million gas budget.'],
  ['BRAINVAULT_WORKER_LOAD_FAILED', 'The browser could not start key derivation. Check that the wallet server is running, then reload the page and retry.'],
  ['OWNER_RUNTIME_MISMATCH', 'These endpoints belong to different runtimes. Select a destination offered by the same hub operator.'],
  ['ACCOUNT_FROZEN', 'This account is frozen for a dispute. Use another active account or open Manage to follow the dispute.'],
  ['RECEIVE_CAPACITY_ACCOUNT_MISSING', 'The receiving account is not ready yet. Check the destination hub connection before retrying.'],
  ['SETTLEMENT_PROJECTED_COLLATERAL_RANGE', 'The requested withdrawal exceeds account collateral. Credit cannot be withdrawn as collateral. Reduce the amount.'],
  ['FAUCET_JURISDICTION_UNAVAILABLE', 'The test-money service cannot reach the selected network. Reconnect that network and retry.'],
  ['FAUCET_WALLET_ETH_UNDERFUNDED', 'The test-money service has run out of gas on this network. Its operator must refill it before this request can succeed.'],
  ['FAUCET_WALLET_TOKEN_UNDERFUNDED', 'The test-money service does not have enough of this token. Its operator must refill it before this request can succeed.'],
  ['PUSH_TOKEN_PROVIDER_UNAVAILABLE', 'This browser cannot register push notifications. Keep the wallet online or use a supported device.'],
  ['RECOVERY_BACKUP_FILE_JSON_INVALID', 'This file could not be read as JSON. Choose the original encrypted backup file or export a new copy from your wallet.'],
  ['RECOVERY_BACKUP_FILE_EMPTY', 'This file contains no encrypted wallet backup. Choose another backup exported from your wallet.'],
  ['TOWER_BUNDLE_NOT_FOUND', 'No encrypted backup was found on this tower. Check the tower address or import your saved backup.'],
  ['WALLET_OPEN_IN_OTHER_TAB', 'This wallet is open in another tab. Click Continue to switch it here.'],
  ['STORAGE_SCHEMA_MISMATCH', 'The wallet data saved on this device was written by another version of the wallet. Open it with that version, or restore it from a backup.'],
  ['DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY', 'The network at this address was replaced, so the wallet data saved on this device no longer matches it. Make sure you have a backup before you reset the local data.'],
  ['BACKUP_TOWER_UNREACHABLE', 'The backup tower did not answer. Check its address, or save a backup file instead.'],
  ['WATCHTOWER_PROXY_FAILED', 'The backup tower did not answer. Check its address, or save a backup file instead.'],
  ['TOWER_RECEIPT_', 'The tower did not confirm this backup, so it does not count. Try again, or save a backup file instead.'],
  ['estimateGas', 'The network refused this transaction before it was sent. Check that your signer has enough ETH for gas, then try again.'],
  ['insufficient funds', 'Your signer does not have enough ETH for gas. Add some and try again.'],
  ['EMBEDDED_ENV_MISSING', 'The local runtime was interrupted during startup. Retry or create a fresh demo runtime.'],
  ['Failed to fetch', 'The service could not be reached. Check your connection and whether the local stack is running.'],
];

/** The sentence together with the complete diagnostic, for screens without a disclosure. */
export function explainWalletError(message: string): string {
  const match = explanations.find(([code]) => message.includes(code));
  return match && !message.includes(match[1]) ? `${match[1]}\n${message}` : message;
}

const UNKNOWN_FAILURE = 'Something went wrong. Try again, or reload the page if it keeps failing.';
const LONG_HEX = /0x[0-9a-fA-F]{16,}/g;
/** An error code, a JSON body, an HTTP status or a key=value dump. */
const RAW = /\b[A-Z0-9]+(?:_[A-Z0-9]+)+\b|[[{]\s*["{]|\bHTTP\s?\d{3}\b|\b[A-Za-z]+=/;

function plainSentence(message: string): string {
  const known = explanations.find(([code]) => message.includes(code));
  if (known) return known[1];
  const text = message
    .replace(/^[A-Z0-9]+(?:_[A-Z0-9]+)+:\s+/, '')
    .replace(LONG_HEX, id => `${id.slice(0, 6)}…${id.slice(-4)}`);
  const raw = text.search(RAW);
  if (raw < 0) return text;
  const lead = text.slice(0, raw).replace(/[\s:;,·([-]+$/, '');
  if (lead.split(/\s+/).length < 3) return UNKNOWN_FAILURE;
  return /[.!?]$/.test(lead) ? lead : `${lead}.`;
}

/** One sentence for the person; `details` keeps the exact diagnostic whenever the sentence left something out. */
export function walletErrorParts(message: string): { sentence: string; details: string | null } {
  const sentence = plainSentence(message);
  return { sentence, details: sentence === message ? null : message };
}
