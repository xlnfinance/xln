import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { CATALOG_TOKENS, DEFAULT_TOKENS } from '@xln/core/jurisdiction/machine/config/default-tokens';
import { growRecording } from './live';
import { createPlayback } from './playback';
import { sumNetwork } from './sums';
import { publishedCatalog } from './recording-catalog';
import { parseRecordingList, readRecording } from './recordings';

const folder = join(import.meta.dir, '../../../../frontend/static/recordings');
const read = (id: string) => new Uint8Array(readFileSync(join(folder, `${id}.xln`)));

test('all public recordings have the units of their captured registry', () => {
	const list = parseRecordingList(JSON.parse(readFileSync(join(folder, 'index.json'), 'utf8')));
	expect(list.length).toBeGreaterThanOrEqual(27);
	for (const { id, kind } of list) {
		const catalog = publishedCatalog(read(id));
		const expected = id === 'live-registration'
			? [{ symbol: 'USDT', decimals: 6 }, { symbol: 'WETH', decimals: 18 }, { symbol: 'LRA', decimals: 6 }, { symbol: 'LRB', decimals: 8 }]
			: kind === 'load' ? CATALOG_TOKENS : DEFAULT_TOKENS;
		const entries = expected.map(({ symbol, decimals }, index): [number, { symbol: string; decimals: number }] => [index + 1, { symbol, decimals }]);
		expect({ id, entries: catalog && [...catalog] }).toEqual({ id, entries });
	}
});

test('the local registry gives the eight-decimal reserve of Company its actual symbol', async () => {
	const recording = await readRecording(read('live-registration'));
	const frames = Object.values(recording.runtimes[0]!.trail.frames);
	expect(frames.some(frame => frame.entities.some(({ core }) =>
		core?.profile.name === 'Company' && core.reserves.get(4) === 2_500_000_001n))).toBe(true);
	expect(recording.catalog?.get(4)).toEqual({ symbol: 'LRB', decimals: 8 });
	expect(Object.keys(recording)).not.toContain('catalog');
});

test('a file with the same id and different contents cannot inherit the published units', async () => {
	const original = read('ahb');
	const { title, catalog } = await readRecording(original);
	expect(catalog?.get(1)).toEqual({ symbol: 'USDC', decimals: 6 });
	const text = gunzipSync(original).toString('utf8').replace(title, 'A personal recording');
	const copy = await readRecording(new TextEncoder().encode(text));
	expect(copy.id).toBe('ahb');
	expect(copy.title).toBe('A personal recording');
	expect(copy.catalog).toBeUndefined();
});

test('a live window never borrows a single ticker across chain ids or Depositories', async () => {
	const { trail } = (await readRecording(read('ahb'))).runtimes[0]!;
	const frame = Object.values(trail.frames).find(one => one.entities.some(entity => entity.core))!;
	const first = { chainId: 31337, depository: '0x1111111111111111111111111111111111111111', tokens: [{ tokenId: 1, symbol: 'USDC', decimals: 6 }] };
	const at = (chainId: number, depositoryAddress: string) => ({
		...frame,
		entities: frame.entities.map(entity => ({ ...entity, summary: { ...entity.summary, jurisdiction: { chainId, depositoryAddress } } })),
	});
	expect(growRecording(null, frame, [first]).catalog).toBeUndefined();
	const one = at(first.chainId, first.depository);
	const live = growRecording(null, one, [first]);
	expect(live.catalog?.get(1)).toEqual({ symbol: 'USDC', decimals: 6 });
	for (const other of [
		{ chainId: 31338, depository: first.depository },
		{ chainId: first.chainId, depository: '0x2222222222222222222222222222222222222222' },
	]) {
		const second = { ...other, tokens: [{ tokenId: 1, symbol: 'LRB', decimals: 8 }] };
		const next = { ...at(other.chainId, other.depository), height: one.height + 1 };
		expect(growRecording(null, next, [first]).catalog).toBeUndefined();
		const switched = growRecording(live, next, [first, second]);
		expect(switched.catalog).toBeUndefined();
		const id = one.entities.find(entity => entity.core)!.summary.entityId;
		expect(switched.catalogFor?.(id)).toBeUndefined();
		expect(growRecording(null, { ...one, entities: [...one.entities, ...next.entities] }, [first, second]).catalog).toBeUndefined();
	}
});

test('live Figures keeps balances in the units of their own Depositories', async () => {
	const { trail } = (await readRecording(read('ahb'))).runtimes[0]!;
	const frame = Object.values(trail.frames).find(one => one.entities.some(entity => entity.core))!;
	const sample = frame.entities.find(entity => entity.core)!;
	const registries = [
		{ chainId: 31337, depository: '0x1111111111111111111111111111111111111111', tokens: [{ tokenId: 1, symbol: 'USDC', decimals: 6 }] },
		{ chainId: 31337, depository: '0x2222222222222222222222222222222222222222', tokens: [{ tokenId: 1, symbol: 'LRB', decimals: 8 }] },
	];
	const minor = 100_000_000n;
	const entities = registries.map(({ chainId, depository }, index) => {
		const entityId = '0x' + String(index + 1).repeat(64);
		return {
			summary: { ...sample.summary, entityId, jurisdiction: { chainId, depositoryAddress: depository } },
			core: { ...sample.core!, entityId, reserves: new Map([[1, minor]]) },
			accounts: { ...sample.accounts, items: [] },
		};
	});
	const live = growRecording(null, { ...frame, entities }, registries);
	const { replicas, amounts } = createPlayback(live).momentAt(1);
	const figures = sumNetwork(replicas, amounts).filter(({ token }) => token === 1);
	expect(live.catalog).toBeUndefined();
	expect(figures.map(({ sums, token, source }) => amounts.fullAmount(sums.reserves, token, source))).toEqual(['100 USDC', '1 LRB']);
	const [one, other] = entities.map(({ summary }) => summary.entityId);
	expect(amounts.fullAmount(minor, 1, `${one}:peer`)).toBe('100 USDC');
	expect(amounts.fullAmount(minor, 1, `${one}:${other}`)).toBe('100,000,000 base units (#1)');
	expect(amounts.fullAmount(minor, 1)).toBe('100,000,000 base units (#1)');
});
