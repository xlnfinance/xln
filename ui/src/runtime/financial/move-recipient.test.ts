import { expect, test } from 'bun:test';
import { buildMoveTxs, nativeGasAsset, normalizeMoveRecipient, resolveMoveJurisdictionMode, validateMove, type MoveIntent } from './move';

const tron = 'TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC';
const hex = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
const self = `0x${'11'.repeat(32)}`;

const intent = (externalRecipient: string): MoveIntent => ({
	from: 'reserve',
	to: 'external',
	tokenId: 1,
	amount: 5n,
	sourceAccountId: '',
	targetEntityId: '',
	targetHubId: '',
	reserveRecipientId: '',
	externalRecipient,
	tokenAddress: '',
});
const check = (externalRecipient: string): string | null =>
	validateMove({ intent: intent(externalRecipient), mode: 'now', self, selfSigner: hex, available: 10n, awaiting: false, sentBatch: false, allowance: null });

test('a TRON Base58 recipient normalized at the canonical boundary pays the same 20-byte EOA as its hex form', () => {
	const recipient = normalizeMoveRecipient(tron, 'tron');
	expect(check(recipient)).toBeNull();
	expect(buildMoveTxs(self, intent(recipient), 'now')).toEqual(buildMoveTxs(self, intent(hex), 'now'));
});

test('without a TRON J-adapter, Base58 is rejected rather than reinterpreted', () => {
	expect(normalizeMoveRecipient(` ${tron} `, 'rpc')).toBe(tron);
	expect(check(normalizeMoveRecipient(tron, undefined))).toBe('That is not a valid wallet address');
	expect(normalizeMoveRecipient(hex.toUpperCase().replace('0X', '0x'), undefined)).toBe(hex);
});

test('remote TRON wallets resolve tron mode and 6-decimal TRX native gas without local adapter', () => {
	const mode = resolveMoveJurisdictionMode(null, null, self, hex, 728126428);
	expect(mode).toBe('tron');
	expect(check(normalizeMoveRecipient(tron, mode))).toBeNull();
	expect(nativeGasAsset(728126428)).toEqual({ symbol: 'TRX', decimals: 6 as never });
	expect(nativeGasAsset(11155111)).toEqual({ symbol: 'ETH', decimals: 18 as never });
});

test('reserve->account funding is rejected until the counterparty signs the account', () => {
	const r2cIntent: MoveIntent = {
		from: 'reserve',
		to: 'account',
		tokenId: 1,
		amount: 5n,
		sourceAccountId: '',
		targetEntityId: self,
		targetHubId: `0x${'22'.repeat(32)}`,
		reserveRecipientId: '',
		externalRecipient: '',
		tokenAddress: '',
	};
	expect(validateMove({
		intent: r2cIntent,
		mode: 'now',
		self,
		selfSigner: hex,
		available: 10n,
		awaiting: false,
		sentBatch: false,
		allowance: null,
		targetAccountSigned: false,
	})).toBe('Wait for the counterparty to sign this account before funding it');
	expect(validateMove({
		intent: r2cIntent,
		mode: 'now',
		self,
		selfSigner: hex,
		available: 10n,
		awaiting: false,
		sentBatch: false,
		allowance: null,
		targetAccountSigned: true,
		targetAccountHasToken: false,
	})).toBe('Add this token to the account before funding it');
	expect(validateMove({
		intent: r2cIntent,
		mode: 'now',
		self,
		selfSigner: hex,
		available: 10n,
		awaiting: false,
		sentBatch: false,
		allowance: null,
		targetAccountSigned: true,
		targetAccountHasToken: true,
	})).toBeNull();
});
