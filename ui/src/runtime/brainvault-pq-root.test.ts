import { expect, test } from 'bun:test';
import { bytesToHex, derivePqSeed } from '../../../brainvault/src/core/index.ts';
import { useApp } from './store';

test('sessionPqRoots stores an isolated 32-byte copy and wipes it on lockAll', () => {
	const source = new Uint8Array(32).fill(0x5a);
	const vaultId = '0x00000000000000000000000000000000000000ab';
	useApp.getState().setSessionPqRoot(vaultId, source);
	source.fill(0);

	const stored = useApp.getState().sessionPqRoots[vaultId];
	expect(stored).toBeDefined();
	expect(stored?.length).toBe(32);
	expect(stored?.[0]).toBe(0x5a);

	useApp.getState().lockAll();
	expect(stored?.[0]).toBe(0);
	expect(useApp.getState().sessionPqRoots[vaultId]).toBeUndefined();
});

test('setSessionPqRoot rejects non-32-byte buffers', () => {
	expect(() => useApp.getState().setSessionPqRoot('0xabc', new Uint8Array(16))).toThrow(
		'SESSION_PQ_ROOT_LENGTH_INVALID:16',
	);
});

test('derivePqSeed over copied session V1 root matches original without mutating it', async () => {
	const root = new Uint8Array(32);
	for (let i = 0; i < 32; i += 1) root[i] = i + 1;
	const vaultId = '0x00000000000000000000000000000000000000cd';
	useApp.getState().setSessionPqRoot(vaultId, root);

	const stored = useApp.getState().sessionPqRoots[vaultId]!;
	const workingCopy = new Uint8Array(stored);
	const derivedFromCopy = await derivePqSeed(workingCopy, { suite: 'ml-dsa-65', account: 0, epoch: 0 });
	workingCopy.fill(0);
	const derivedExpected = await derivePqSeed(root, { suite: 'ml-dsa-65', account: 0, epoch: 0 });

	expect(bytesToHex(derivedFromCopy)).toBe(bytesToHex(derivedExpected));
	expect(stored[0]).toBe(1);
	useApp.getState().clearSessionPqRoot(vaultId);
	expect(stored[0]).toBe(0);
});

test('setSessionPqRoot preserves bytes when called with the currently stored aliased buffer', () => {
	const vaultId = '0x00000000000000000000000000000000000000ef';
	const source = new Uint8Array(32).fill(0x7c);
	useApp.getState().setSessionPqRoot(vaultId, source);
	const stored = useApp.getState().sessionPqRoots[vaultId]!;
	useApp.getState().setSessionPqRoot(vaultId, stored);
	const after = useApp.getState().sessionPqRoots[vaultId]!;
	expect(after).not.toBe(stored);
	expect(after.every(byte => byte === 0x7c)).toBe(true);
	expect(stored.every(byte => byte === 0)).toBe(true);
	useApp.getState().clearSessionPqRoot(vaultId);
});
