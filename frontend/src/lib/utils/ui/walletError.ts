/** A refused dollar limit names itself in millionths of a dollar. */
const dollarLimit = (message: string): string => {
  const limit = Number(/:limit=(\d+)/.exec(message)?.[1]) / 1e6;
  return Number.isFinite(limit) ? ` of $${limit.toLocaleString('en-US', { maximumFractionDigits: 6 })}` : '';
};

const explanations: Array<[string, string | ((message: string) => string)]> = [
  ['ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED', message => `The hub would owe you more than your limit${dollarLimit(message)}. Raise the limit or receive less.`],
  ['ACCOUNT_CREDIT_POLICY_PEER_REFUSED', 'The hub refused it, because you would owe it more than it allows. Your money stays where it was.'],
  ['TRUSTED_PAYMENT_HUB_REFUSED', 'The hub did not take this payment, so nothing was paid. Its fee may have changed, or it cannot hold more money for this person now. Pay again to see the new fee, or use another hub.'],
  ['ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED', 'The hub would owe you more than your limit for this token. Raise the limit or receive less.'],
  // This one carries the refusal that it waited out, so it stands first.
  ['CROSS_J_TARGET_READINESS_TIMEOUT', 'No order was placed. The hub on the other network has not confirmed the new limit yet. Try again in a moment.'],
  ['CROSS_J_TARGET_INBOUND_NOT_READY', 'You cannot receive that much there yet. Raise the limit or receive less.'],
  ['TIMEOUT: swap order saved', 'The wallet has not saved this order yet. Look under Your open orders before you place it again.'],
  ['SWAP_COMMAND_SOURCE_CAPACITY_INSUFFICIENT', 'You do not have that much free in this account. Pay less or add money.'],
  ['SWAP_COMMAND_INBOUND_CREDIT_LIMIT_EXCEEDED', 'This amount is too large to receive. Enter a smaller one.'],
  ['SWAP_COMMAND_ORDER_TOO_SMALL', 'This amount is too small to trade. Enter a larger one.'],
  ['SWAP_HUB_SIGNER_UNAVAILABLE', 'The hub cannot be reached right now. Try again in a moment.'],
  ['Too many open same-j swap offers', 'This account already holds as many open orders as it can. Cancel one of them and try again.'],
  ['Insufficient receive capacity', 'You cannot receive that much in this account yet. Raise the limit or enter a smaller amount.'],
  ['Insufficient capacity', 'You do not have that much free in this account. Your money stays where it was.'],
  ['insufficient_capacity', 'You do not have that much free in this account. Your money stays where it was.'],
  ['account_in_dispute', 'The account is closed for a dispute. Your money stays where it was. Pay through another account.'],
  ['HTLC_PAYMENT_DESCRIPTION_INVALID', 'The note is too long. Shorten it and pay again. Your money stays where it was.'],
  ['ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED', 'This account has reached its dispute gas budget. Wait for pending payments to finish or close swap orders before adding more obligations, or use another account. The limit keeps newly signed proofs within the 5 million gas budget.'],
  ['LENDING_FUND_OWNED_BALANCE_INSUFFICIENT', 'You can save only your own money. Credit from the bank does not count. Nothing was saved.'],
  ['LENDING_CREDIT_EXPOSURE_EXCEEDED', 'With this, the debt in this account could grow above its credit limit, interest included. Nothing was changed. Choose a smaller amount or raise the limit first.'],
  ['LENDING_SAVINGS_RATE_NOT_APPROVED', 'The bank changed its savings rate. Nothing was saved and your money is still in your balance. Check the new rate and try again.'],
  ['LENDING_BORROW_AUTHORIZATION', 'This loan request has expired or no longer matches. You owe nothing. Ask again.'],
  ['LENDING_REPAY_COVENANT_CHANGED', 'The debt changed while you were paying. No money was taken. Check the amount and pay again.'],
  ['LENDING_INTENT_REPLAY', 'This was already done once, so it was not done again.'],
  ['LENDING_CLOSE_POSITION_NOT_OPEN', 'These savings are already closed or being paid out.'],
  ['LENDING_LOAN_NOT_FOUND', 'This loan is no longer open. No money was taken.'],
  ['LENDING_HUB_ACCOUNT_MISSING', 'You have no account with this bank. Open one first.'],
  ['LENDING_TOKEN_NOT_ENABLED', 'This account does not hold this asset yet. Add it under Manage first.'],
  ['LENDING_FACILITY_EPOCH_MISMATCH', 'This account changed on the network at the same moment. Nothing was approved. Check it and approve again.'],
  ['LENDING_POLICY_BANK_REQUIRED', 'Only a bank can publish rates and approve loans.'],
  ['LENDING_TOKEN_METADATA_REQUIRED', 'The network has not confirmed this asset yet. Try again in a moment.'],
  ['TIMEOUT: bank facility commitment', 'The bank approved you, but its signature has not arrived yet. No loan was sent and you owe nothing. Try again in a moment.'],
  // Answers of the automatic credit officer. Two of them are also the end of a longer code, so they fit both.
  ['BANK_TERMS_UNAVAILABLE', 'The bank has no offer for this asset and term right now. Nothing was changed.'],
  ['ACCOUNT_UNAVAILABLE', 'This account cannot be used for this right now: it is closed, in a dispute or does not hold this asset. No money was moved.'],
  ['ACCOUNT_EPOCH_REVIEW_REQUIRED', 'This account went through a dispute, so a person at the bank must approve your loan. You owe nothing.'],
  ['BORROWER_LIMIT', 'This is more than the bank lends you automatically right now. Ask for less or repay a loan first. Nothing was borrowed.'],
  ['DAILY_LIMIT', 'The bank has reached its limit for automatic loans to you today. Ask for less or try again tomorrow. Nothing was borrowed.'],
  ['DEFAULT_OR_DISPUTE', 'A late loan or a dispute with this bank stops new automatic loans. Repay it first. Nothing was borrowed.'],
  ['TESTNET_ONLY', 'The automatic loan check works only on the test network. A person at the bank must approve you. Nothing was borrowed.'],
  ['OFFICER_BUSY', 'The bank is checking another request. Nothing was borrowed. Try again in a moment.'],
  ['CREDIT_OFFICER_UNAVAILABLE', 'The bank cannot check loans right now. Nothing was borrowed. Try again in a moment.'],
  ['HUB_COMMAND_UNAVAILABLE', 'The bank cannot approve loans right now. Nothing was borrowed. Try again in a moment.'],
  ['HUB_AUTHORITY_UNAVAILABLE', 'The bank cannot approve loans right now. Nothing was borrowed. Try again in a moment.'],
  ['WRONG_HUB', 'This bank has no automatic loan check. A person at the bank must approve you. Nothing was borrowed.'],
  ['INVALID_PROOF', 'The bank did not accept this request. Nothing was borrowed. Send it again.'],
  ['PROOF_REUSED', 'The bank already answered this request. Nothing more was borrowed. Send it again if you still need it.'],
  ['USD_RATE_UNAVAILABLE', 'This asset has no dollar rate here, so this does not work with it. Choose another asset.'],
  ['request_collateral: insufficient fee capacity', 'You do not have enough free money in this account for the fee. No fee was charged.'],
  ['request_collateral: hub has no committed fee policy', 'The hub has not published its collateral fee for this asset yet. No fee was charged.'],
  ['request_collateral: ', 'This collateral request no longer fits the terms of the hub. No fee was charged. Ask for a new quote.'],
  ['REBALANCE_POLICY_USD_INVALID', 'These collateral limits do not fit together. The first limit must be above zero and not above the second.'],
  ['REBALANCE_POLICY_INVALID', 'These collateral limits do not fit together. The first limit must be above zero and not above the second.'],
  ['BRAINVAULT_WORKER_LOAD_FAILED', 'The browser could not start key derivation. Check that the wallet server is running, then reload the page and retry.'],
  ['OWNER_RUNTIME_MISMATCH', 'These endpoints belong to different runtimes. Select a destination offered by the same hub operator.'],
  ['RUNTIME_COMMAND_NOT_READY:j-catchup', 'The wallet has not caught up with one of these networks yet, so nothing was sent. Try again when the network notice at the top is gone.'],
  ['ENTITY_PROPOSAL_VOTED_DOWN', 'The board voted against this request. Nothing was done.'],
  ['ACCOUNT_FROZEN', 'This account is frozen for a dispute. Use another active account or open Manage to follow the dispute.'],
  ['RECEIVE_CAPACITY_ACCOUNT_MISSING', 'The receiving account is not ready yet. Check the destination hub connection before retrying.'],
  ['SETTLEMENT_PROJECTED_COLLATERAL_RANGE', 'The requested withdrawal exceeds account collateral. Credit cannot be withdrawn as collateral. Reduce the amount.'],
  ['FAUCET_JURISDICTION_UNAVAILABLE', 'The test-money service cannot reach the selected network. Reconnect that network and retry.'],
  ['FAUCET_WALLET_ETH_UNDERFUNDED', 'The test-money service has run out of gas on this network. Its operator must refill it before this request can succeed.'],
  ['FAUCET_WALLET_TOKEN_UNDERFUNDED', 'The test-money service does not have enough of this token. Its operator must refill it before this request can succeed.'],
  ['PUSH_TOKEN_PROVIDER_UNAVAILABLE', 'This browser cannot register push notifications. Keep the wallet online or use a supported device.'],
  ['RECOVERY_BACKUP_FILE_JSON_INVALID', 'This file could not be read as JSON. Choose the original encrypted backup file or export a new copy from your wallet.'],
  ['RECOVERY_BACKUP_FILE_EMPTY', 'This file contains no encrypted wallet backup. Choose another backup exported from your wallet.'],
  ['TOWER_BUNDLE_NOT_FOUND', 'This tower has no backup for exactly these keys. Check your name, passphrase and level, or your words, and the address of the tower.'],
  ['RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH', 'This backup belongs to another wallet. Check your name, passphrase and level, or your words, or choose another file.'],
  ['RECOVERY_BUNDLE_BEFORE_RESET', 'This backup was made before the reset of the test network. Your keys can be restored, the balances in it cannot.'],
  ['RECOVERY_BUNDLE_DAMAGED', 'This backup is damaged and does not open. Choose another copy of the file, or restore from your backup tower.'],
  ['RECOVERY_BUNDLE_UNREADABLE', 'A newer version of this app wrote this backup. Update the app, then try again.'],
  ['WALLET_OPEN_IN_OTHER_TAB', 'This wallet is open in another tab. Click Continue to switch it here.'],
  ['STORAGE_SCHEMA_MISMATCH', 'The wallet data saved on this device was written by another version of the wallet. Open it with that version, or delete it here and restore your backup.'],
  ['WALLET_DATA_UNREADABLE', 'The data of this wallet in this browser cannot be read. Reload the page and try once more. If that does not help, delete the data here and restore your backup.'],
  ['DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY', 'This site now runs on another network. Your saved wallets still open here with their old balances. Open each one and save its backup file. Then clear the old data to start on the new network.'],
  ['RESET_INDEXED_DB_DELETE_BLOCKED', 'Another tab still uses this data. Close the other tabs of this wallet, then try again.'],
  ['BACKUP_TOWER_UNREACHABLE', 'The backup tower did not answer. Check its address, or save a backup file instead.'],
  ['WATCHTOWER_PROXY_FAILED', 'The backup tower did not answer. Check its address, or save a backup file instead.'],
  ['TOWER_RECEIPT_', 'The tower did not confirm this backup, so it does not count. Try again, or save a backup file instead.'],
  ['estimateGas', 'The network refused this transaction before it was sent. Check that you have enough of its coin (ETH, or TRX on Tron) for the fee, then try again.'],
  ['insufficient funds', 'You do not have enough of the coin of this network (ETH, or TRX on Tron) for the fee. Add some, then it can go through.'],
  ['TRON_TRANSACTION_FEE_LIMIT_EXCEEDED', 'The network asks a higher fee than this wallet may offer. Nothing was sent. Wait until the fee falls.'],
  ['REVEAL_CARRIER_CHAIN_NOT_CONNECTED', 'This wallet is not connected to one of the two networks of the swap. Connect that network.'],
  ['REVEAL_CARRIER_FINAL_BLOCK_UNREAD', 'Your wallet asked the two networks of this swap for its final result, and one of them did not give it. Your wallet asks again by itself. If this lasts, choose another node for that network in Settings.'],
  ['DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL', 'This dispute pays you for a swap between networks, and the result of that swap is not confirmed here yet. If the dispute ended now, you would get nothing for the swap, so its end waits. Your wallet brings the result by itself: keep it open and online.'],
  ['CROSS_J_REVEAL_REFUSED', 'The other network returned a proof of this swap that no network accepts, so it was not sent. The rest of the dispute goes on without it.'],
  ['REVEAL_WAITS_FOR_EARLIER_TRANSACTIONS', 'An earlier transaction of this wallet on that network goes first. This one follows by itself.'],
  ['J_GAS_NETWORK_', 'The network did not answer. Check your connection, or choose another node for this network in Settings.'],
  ['EMBEDDED_ENV_MISSING', 'The local runtime was interrupted during startup. Retry or create a fresh demo runtime.'],
  ['Failed to fetch', 'The service could not be reached. Check your connection, then try again.'],
];

const explanationOf = (message: string): string | undefined => {
  const text = explanations.find(([code]) => message.includes(code))?.[1];
  return typeof text === 'function' ? text(message) : text;
};

/** The sentence together with the complete diagnostic, for screens without a disclosure. */
export function explainWalletError(message: string): string {
  const known = explanationOf(message);
  return known && !message.includes(known) ? `${known}\n${message}` : message;
}

/** Why the engine refused a command, or null when it wrote only a code that no sentence explains. */
export const refusalSentence = (reason: string): string | null =>
  explanationOf(reason) ?? (!reason || RAW.test(reason) ? null : reason);

const UNKNOWN_FAILURE = 'Something went wrong. Try again, or reload the page if it keeps failing.';
const LONG_HEX = /0x[0-9a-fA-F]{16,}/g;
/** An error code, a JSON body, an HTTP status or a key=value dump. */
const RAW = /\b[A-Z0-9]+(?:_[A-Z0-9]+)+\b|[[{]\s*["{]|\bHTTP\s?\d{3}\b|\b[A-Za-z]+=/;

function plainSentence(message: string): string {
  const known = explanationOf(message);
  if (known) return known;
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
