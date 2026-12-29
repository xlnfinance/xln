import { expect, test } from 'bun:test';
import { awaitingCounterparty, buildMoveTxs, foreignRecipient, isSameOwnAccountRoute, isUnknownEntity, nativeGasAsset, networkAddress, normalizeMoveRecipient, resolveMoveJurisdictionMode, validateMove, type MoveIntent } from './move';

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
	validateMove({ intent: intent(externalRecipient), self, available: 10n, awaiting: false, sentBatch: false, allowance: null });

test('account-to-account blocks same own account but allows paying another entity through the same hub', () => {
	const hub = `0x${'22'.repeat(32)}`;
	const bob = `0x${'33'.repeat(32)}`;
	const ownSelf: MoveIntent = {
		...intent(''),
		from: 'account',
		to: 'account',
		sourceAccountId: hub,
		targetEntityId: self,
		targetHubId: hub,
	};
	const toBobSameHub: MoveIntent = {
		...ownSelf,
		targetEntityId: bob,
	};
	expect(isSameOwnAccountRoute(self, ownSelf)).toBe(true);
	expect(isSameOwnAccountRoute(self, toBobSameHub)).toBe(false);
	expect(validateMove({ intent: ownSelf, self, available: 10n, awaiting: false, sentBatch: false, allowance: null })).toBe('Same account on both sides');
	expect(validateMove({ intent: toBobSameHub, self, available: 10n, awaiting: false, sentBatch: false, allowance: null })).toBeNull();
});

test('a TRON Base58 recipient normalized at the canonical boundary pays the same 20-byte EOA as its hex form', () => {
	const recipient = normalizeMoveRecipient(tron, 'tron');
	expect(check(recipient)).toBeNull();
	expect(buildMoveTxs(self, intent(recipient))).toEqual(buildMoveTxs(self, intent(hex)));
});

test('a TRON wallet shows the T address of the same account, every other network keeps hex', () => {
	expect(networkAddress(hex, 728126428)).toBe(tron);
	expect(networkAddress(hex, 1)).toBe(hex);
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
	expect(nativeGasAsset(728126428, undefined)).toEqual({ symbol: 'TRX', decimals: 6 as never });
	expect(nativeGasAsset(11155111, undefined)).toEqual({ symbol: 'ETH', decimals: 18 as never });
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
		self,
		available: 10n,
		awaiting: false,
		sentBatch: false,
		allowance: null,
		targetAccountSigned: false,
	})).toBe('Wait for the counterparty to sign this account before funding it');
	expect(validateMove({
		intent: r2cIntent,
		self,
		available: 10n,
		awaiting: false,
		sentBatch: false,
		allowance: null,
		targetAccountSigned: true,
		targetAccountHasToken: false,
	})).toBe('Add this token to the account before funding it');
	expect(validateMove({
		intent: r2cIntent,
		self,
		available: 10n,
		awaiting: false,
		sentBatch: false,
		allowance: null,
		targetAccountSigned: true,
		targetAccountHasToken: true,
	})).toBeNull();
});

test('external->reserve and account->reserve preserve a remote reserve recipient', () => {
	const recipient = `0x${'33'.repeat(32)}`;
	const hub = `0x${'22'.repeat(32)}`;
	const extToRemote = buildMoveTxs(self, {
		from: 'external',
		to: 'reserve',
		tokenId: 1,
		amount: 25n,
		sourceAccountId: '',
		targetEntityId: '',
		targetHubId: '',
		reserveRecipientId: recipient,
		externalRecipient: '',
		tokenAddress: '0x0000000000000000000000000000000000000001',
	});
	expect(extToRemote).toEqual([{
		type: 'e2r',
		data: {
			contractAddress: '0x0000000000000000000000000000000000000001',
			targetEntityId: recipient,
			amount: 25n,
			internalTokenId: 1,
		},
	}]);

	const acctToRemote = buildMoveTxs(self, {
		from: 'account',
		to: 'reserve',
		tokenId: 1,
		amount: 25n,
		sourceAccountId: hub,
		targetEntityId: '',
		targetHubId: '',
		reserveRecipientId: recipient,
		externalRecipient: '',
		tokenAddress: '',
	});
	expect(acctToRemote[0]?.type).toBe('settle_propose');
	if (acctToRemote[0]?.type === 'settle_propose') {
		expect(acctToRemote[0].data.continuation?.actions).toEqual([{ type: 'r2r', toEntityId: recipient, tokenId: 1, amount: 25n }]);
	}
});

test('direct jurisdiction->jurisdiction transfer sends now without allowance and refuses batch draft', () => {
	const direct: MoveIntent = {
		from: 'external',
		to: 'external',
		tokenId: 1,
		amount: 10n,
		sourceAccountId: '',
		targetEntityId: '',
		targetHubId: '',
		reserveRecipientId: '',
		externalRecipient: hex,
		tokenAddress: '0x0000000000000000000000000000000000000001',
	};
	expect(validateMove({ intent: direct, self, available: 20n, awaiting: false, sentBatch: false, allowance: 0n })).toBeNull();
	expect(validateMove({ intent: direct, self, available: 20n, awaiting: false, sentBatch: true, allowance: 0n })).toBeNull();
	expect(validateMove({ intent: { ...direct, tokenAddress: '' }, self, available: 20n, awaiting: false, sentBatch: false, allowance: 0n }))
		.toBe('This token has no contract in this jurisdiction');
});

test('a sent J-batch blocks another reserve withdrawal, and a move is only ever added', () => {
	expect(validateMove({ intent: intent(hex), self, available: 10n, awaiting: false, sentBatch: true, allowance: null })).toContain('J-batch');
	const hub = `0x${'22'.repeat(32)}`;
	const place = { sourceAccountId: hub, targetHubId: hub, targetEntityId: self, reserveRecipientId: self, tokenAddress: '0x0000000000000000000000000000000000000001' };
	for (const from of ['external', 'reserve', 'account'] as const) for (const to of ['external', 'reserve', 'account'] as const) {
		if (from === 'external' && to === 'external') continue;
		const txs = buildMoveTxs(self, { ...intent(hex), ...place, from, to });
		expect(txs.length).toBeGreaterThan(0);
		expect(txs.some(tx => tx.type === 'j_broadcast' || (tx.type === 'settle_propose' && tx.data.continuation?.broadcast))).toBe(false);
	}
});

test('a hub that does not answer blocks only its own account', () => {
	const silent = `0x${'22'.repeat(32)}`;
	const other = `0x${'33'.repeat(32)}`;
	const wallet = { accounts: [
		{ counterpartyId: silent, settlement: 'awaiting_them' },
		{ counterpartyId: other, settlement: 'none' },
	] } as Parameters<typeof awaitingCounterparty>[0];
	expect(awaitingCounterparty(wallet, 'account', silent)).toBe(true);
	expect(awaitingCounterparty(wallet, 'account', other)).toBe(false);
	expect(awaitingCounterparty(wallet, 'reserve', silent)).toBe(false);
	// Waiting never finishes a settlement that an unsent batch holds up: the person must send that batch.
	const again: MoveIntent = { ...intent(''), from: 'account', to: 'reserve', sourceAccountId: silent, reserveRecipientId: self };
	expect(validateMove({ intent: again, self, available: 10n, awaiting: true, sentBatch: false, allowance: null })).toContain('sign it there');
});

test('a transfer to another entity is recognised, and an ID the wallet never saw is reported', () => {
	const known = `0x${'33'.repeat(32)}`;
	const unknown = `0x${'44'.repeat(32)}`;
	const wallet = { summaries: [{ entityId: known }] } as Parameters<typeof isUnknownEntity>[0];
	const toReserve = (reserveRecipientId: string): MoveIntent => ({ ...intent(''), to: 'reserve', reserveRecipientId });
	expect(foreignRecipient(self, toReserve(self))).toBeNull();
	expect(foreignRecipient(self, toReserve(unknown))).toBe(unknown);
	expect(foreignRecipient(self, { ...intent(''), to: 'account', targetEntityId: known })).toBe(known);
	expect(foreignRecipient(self, intent(hex))).toBeNull();
	expect(isUnknownEntity(wallet, unknown)).toBe(true);
	expect(isUnknownEntity(wallet, known)).toBe(false);
	const cut = validateMove({ intent: toReserve(unknown.slice(0, -1)), self, available: 10n, awaiting: false, sentBatch: false, allowance: null });
	expect(cut).toContain('not a full entity ID');
});

test('a manual EVM deployment without a known currency never prices its gas as Ether', () => {
	expect(nativeGasAsset(31339, undefined).symbol).not.toBe('ETH');
});
