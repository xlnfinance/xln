import { sendRuntimeInput } from '../commands';
/**
 * On-chain debts recorded by the Depository (`outDebtsByToken` = what this
 * entity owes, `inDebtsByToken` = what others owe it), and the one action the
 * wallet has: have the Depository pay a debtor's debts from the debtor's
 * reserve, oldest first. Anyone may ask for it, so the debtor pays its own
 * debts and the creditor collects with the same
 * `buildDebtEnforcementRuntimeInputFromProjection` the frontend sends.
 */
import type { DebtEntry } from '@xln/core/types/finance/debt';
import type { RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import { getEmbeddedEnv, requireAdapter } from '../adapter';
import { waitFor } from '../tx';
import { getXLN } from '../xln-loader';
import { hostedJAdapter } from './move';

export type DebtGroup = {
	tokenId: number;
	direction: 'out' | 'in';
	entries: DebtEntry[];
	outstanding: bigint;
	/** Next debt the Depository will settle first. */
	nextIndex: number | null;
};

/** Same slot budget as the SvelteKit debt panel. */
export const DEBT_DRAIN_MAX_SLOTS = 100;

const queueIndex = (entry: DebtEntry): number => {
	const index = entry.currentDebtIndex ?? entry.createdDebtIndex;
	return Number.isFinite(index) ? index : Number.MAX_SAFE_INTEGER;
};

function flatten(ledger: Map<number, Map<string, DebtEntry>> | undefined, direction: 'out' | 'in'): DebtGroup[] {
	if (!ledger) return [];
	const groups: DebtGroup[] = [];
	for (const [tokenId, bucket] of ledger.entries()) {
		const entries = Array.from(bucket.values()).sort((left, right) => queueIndex(left) - queueIndex(right) || String(left.debtId).localeCompare(String(right.debtId)));
		if (entries.length === 0) continue;
		const open = entries.filter(entry => entry.remainingAmount > 0n);
		const firstOpen = open[0];
		groups.push({
			tokenId: Number(tokenId),
			direction,
			entries,
			outstanding: open.reduce((sum, entry) => sum + entry.remainingAmount, 0n),
			nextIndex: firstOpen ? queueIndex(firstOpen) : null,
		});
	}
	return groups.sort((left, right) => left.tokenId - right.tokenId);
}

export function debtGroups(frame: RuntimeAdapterViewFrame | null): { owed: DebtGroup[]; owedToUs: DebtGroup[] } {
	const core = frame?.activeEntity?.core;
	return { owed: flatten(core?.outDebtsByToken, 'out'), owedToUs: flatten(core?.inDebtsByToken, 'in') };
}

/** Open debts of one token by debtor: the Depository collects from one debtor at a time. */
export function openDebtsByDebtor(group: DebtGroup): Map<string, DebtEntry[]> {
	const debtors = new Map<string, DebtEntry[]>();
	for (const entry of group.entries) {
		if (entry.remainingAmount <= 0n) continue;
		const debtor = entry.debtor.toLowerCase();
		debtors.set(debtor, [...(debtors.get(debtor) ?? []), entry]);
	}
	return debtors;
}

/** What is still open of `debts` in this frame. The ledger drops a debt that is paid in full. */
export function stillOwed(frame: RuntimeAdapterViewFrame | null, debts: readonly DebtEntry[]): bigint {
	const { owed, owedToUs } = debtGroups(frame);
	const ids = new Set(debts.map(debt => debt.debtId));
	return [...owed, ...owedToUs]
		.flatMap(group => group.entries)
		.reduce((sum, entry) => (ids.has(entry.debtId) ? sum + entry.remainingAmount : sum), 0n);
}

/**
 * The payment needs a block and the network's confirmations before the
 * wallet's own record shows it. On Ethereum that can take over three minutes.
 */
const REPAYMENT_WAIT_MS = 300_000;

/**
 * Have the Depository pay `debts` (one debtor, one token) from the debtor's
 * reserve. Returns when the wallet's own record shows that less is owed: the
 * contract also accepts a call that pays nothing, so a sent call proves nothing.
 */
export async function enforceDebts(input: {
	entityId: string;
	signerId: string;
	jurisdictionName: string;
	debtorId: string;
	debtorName: string;
	tokenId: number;
	tokenSymbol: string;
	debts: readonly DebtEntry[];
}): Promise<void> {
	const ours = input.debtorId.toLowerCase() === input.entityId.toLowerCase();
	// Only a wallet that runs its own Runtime can read another reserve. Any other learns it from the wait below.
	if (getEmbeddedEnv()) {
		const jadapter = await hostedJAdapter(input.entityId, input.signerId);
		if ((await jadapter.getReserves(input.debtorId, input.tokenId)) === 0n) {
			throw new Error(
				ours
					? `Your reserve holds no ${input.tokenSymbol}, so nothing was paid. Move ${input.tokenSymbol} into your reserve and try again.`
					: `${input.debtorName} holds no ${input.tokenSymbol} in its reserve now, so there is nothing to collect. The debt stays open. Try again later.`,
			);
		}
	}
	const before = input.debts.reduce((sum, debt) => sum + debt.remainingAmount, 0n);
	const xln = await getXLN();
	await sendRuntimeInput(
		xln.buildDebtEnforcementRuntimeInputFromProjection({
			entityId: input.debtorId,
			jurisdictionName: input.jurisdictionName,
			tokenId: input.tokenId,
			maxIterations: DEBT_DRAIN_MAX_SLOTS,
			signerId: input.signerId,
			timestamp: Date.now(),
		}),
	);
	const repaid = async (): Promise<boolean> => {
		const frame = await requireAdapter().read<RuntimeAdapterViewFrame>('view-frame', {
			entityId: input.entityId,
			accountsLimit: 1,
			booksLimit: 1,
		});
		return stillOwed(frame, input.debts) < before;
	};
	await waitFor(repaid, 'debt repayment', REPAYMENT_WAIT_MS, 500).catch((error: unknown) => {
		if (!(error instanceof Error) || !error.message.startsWith('TIMEOUT')) throw error;
		throw new Error(
			`No payment of this debt has arrived yet. The debt stays open and nothing is lost. ` +
				`${ours ? 'Your reserve' : `The reserve of ${input.debtorName}`} may be empty or may have gone to older debts first. ` +
				`Check that your signer has gas on this network, then try again.`,
		);
	});
}
