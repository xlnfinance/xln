import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { BOARD_CHANGE_IS_FINAL } from '../../runtime/financial/ownership-activation';

const SEAT = `0x${'11'.repeat(20)}`;
const nothing = (): void => {};
const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= { querySelectorAll: () => [],
	documentElement: { dataset: {}, style: { setProperty: nothing, removeProperty: nothing } },
	head: { appendChild: nothing },
	querySelector: () => null,
	createElement: () => ({ rel: '', href: '' }),
};
g['localStorage'] ??= { getItem: () => null, setItem: nothing, removeItem: nothing };

test('a board change is called final before it can be sent, and a waiting one offers no cancel', async () => {
	const { BoardDraftEditor } = await import('./BoardDraftEditor');
	const { PendingBoardCard } = await import('./PendingBoardCard');
	const form = renderToStaticMarkup(
		<BoardDraftEditor
			title="New board"
			directors={[{ address: SEAT, weight: '1' }]}
			thresholdText="1"
			disabled={false}
			onDirectorsChange={nothing}
			onThresholdChange={nothing}
			onSubmit={nothing}
			submitLabel="Propose this board"
			submitTestId="propose"
		/>,
	);
	expect(form).toContain(BOARD_CHANGE_IS_FINAL);
	expect(form.indexOf(BOARD_CHANGE_IS_FINAL)).toBeLessThan(form.indexOf('data-testid="propose"'));

	const waiting = renderToStaticMarkup(
		<PendingBoardCard
			pending={{ boardHash: '0x', board: { threshold: 1n, validators: [SEAT], shares: { [SEAT]: 1n } }, readyAt: 2n, now: 1n }}
			signerId={SEAT}
			disabled={false}
			busy={false}
			onComplete={nothing}
		/>,
	);
	expect(waiting).toContain('data-testid="pending-board-complete"');
	expect(waiting).not.toMatch(/cancel/i);
});

test('the signer that pays the fee reads that it has no gas and that the step goes on after a top-up', async () => {
	const { GasNote } = await import('./GasNote');
	const note = (balance: bigint | null) =>
		renderToStaticMarkup(<MemoryRouter><GasNote signerId={SEAT} balance={balance} chainId={1} depository={undefined} /></MemoryRouter>);
	expect(note(0n)).toContain('has no ETH for the Jurisdiction fee');
	expect(note(0n)).toContain('sent by itself within a minute');
	expect(note(1n)).toBe('');
	expect(note(null)).toBe('');
});
