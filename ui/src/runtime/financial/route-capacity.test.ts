import { expect, test } from 'bun:test';
import { deriveDelta } from '@xln/core/account/utils';
import { parseHubDirectory } from '$lib/utils/onboarding/hub-directory';
import { hubSamples } from './route-capacity';

const left = '0x' + '1'.repeat(64);
const right = '0x' + '2'.repeat(64);
const depositoryAddress = '0x' + '3'.repeat(40);
const now = 100_000;
const row = {
	tokenId: 1, decimals: 6, asOfMs: now, collateral: '500000000', ondelta: '250000000',
	offdelta: '-100000000', leftCreditLimit: '300000000', rightCreditLimit: '900000000',
};
function directory(chainId = 31337, link = row, operator = true) {
	return parseHubDirectory({
		hubs: [left, right].map((entityId, i) => ({
			entityId, online: true, roleSource: operator ? 'operator-config' : 'profile',
			metadata: { jurisdiction: { chainId, depositoryAddress } },
			links: [{ ...link, counterpartyId: i === 0 ? right : left }],
		})),
	});
}

test('the same public testnet snapshot is read in the direction of each hop', () => {
	const measures = hubSamples(directory(), 'stack:31337:' + depositoryAddress, 1, 6, deriveDelta, now);
	const forward = measures.get(left + '>' + right)?.derived;
	const reverse = measures.get(right + '>' + left)?.derived;
	expect(forward?.outCapacity).toBe(450000000n);
	expect(reverse?.outCapacity).toBe(1250000000n);
	expect(forward?.inCapacity).toBe(reverse?.outCapacity);
});

test('wrong network, stale, unrounded, invalid or unverified samples cannot appear in Pay', () => {
	const stack = 'stack:31337:' + depositoryAddress;
	const samples = (data = directory(), id = stack) => hubSamples(data, id, 1, 6, deriveDelta, now);
	expect(samples(directory(1), 'stack:1:' + depositoryAddress).size).toBe(0);
	expect(samples(directory(31338)).size).toBe(0);
	expect(samples(directory(31337, row, false)).size).toBe(0);
	for (const change of [{ asOfMs: 1 }, { decimals: 18 }, { offdelta: '1' }, { collateral: '-1' }, { tokenId: 2 }]) {
		expect(samples(directory(31337, { ...row, ...change })).size).toBe(0);
	}
});
