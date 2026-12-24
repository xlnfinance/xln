import type { EntityTx, RuntimeInput } from '@xln/core/node/api/public/runtime-module';
import { sendRuntimeInput } from '../commands';
import { getXLN } from '../xln-loader';
import { MAX_VOTE_COMMENT_CHARS, type VoteChoice } from './boardroom-view';

export {
	MAX_BOARD_DIRECTORS,
	MAX_VOTE_COMMENT_CHARS,
	membersWithFullState,
	parseBoardDraft,
	projectBoardroomProposals,
	withObserver,
	type BoardDirectorDraft,
	type BoardroomProposalView,
	type BoardroomVoteView,
	type VoteChoice,
} from './boardroom-view';

const normalize = (value: string): string => value.trim().toLowerCase();

/** Submit a new board resolution into canonical EntityState.proposals via entity_inputs. */
export async function submitBoardResolution(
	entityId: string,
	signerId: string,
	message: string,
): Promise<void> {
	const xln = await getXLN();
	const trimmed = message.trim();
	if (!trimmed) throw new Error('Enter a resolution statement first.');
	if (trimmed.length > MAX_VOTE_COMMENT_CHARS) {
		throw new Error(`Resolution must be at most ${MAX_VOTE_COMMENT_CHARS} characters.`);
	}
	const proposer = normalize(signerId);
	const tx: EntityTx = {
		type: 'propose',
		data: {
			proposer,
			action: { type: 'collective_message', data: { message: trimmed } },
		},
	};
	await sendRuntimeInput({
		runtimeTxs: [],
		entityInputs: [{ entityId: xln.toEntityId(entityId), signerId: proposer, entityTxs: [tx] }],
	} as RuntimeInput);
}

/** Propose the whole new list of observers. Whoever is not on it gets nothing new. */
export async function submitObservers(entityId: string, signerId: string, observers: readonly string[]): Promise<void> {
	const xln = await getXLN();
	const tx: EntityTx = { type: 'setObservers', data: { observers: [...observers] } };
	await sendRuntimeInput({
		runtimeTxs: [],
		entityInputs: [{ entityId: xln.toEntityId(entityId), signerId: normalize(signerId), entityTxs: [tx] }],
	} as RuntimeInput);
}

/** Ask the device of an observer for its last signed frame. The same one as ours proves that it has the full state. */
export async function askObserver(entityId: string, signerId: string, observer: string): Promise<void> {
	const xln = await getXLN();
	await sendRuntimeInput({
		runtimeTxs: [],
		entityInputs: [{
			entityId: xln.toEntityId(entityId),
			signerId: normalize(signerId),
			bftMessage: { kind: 'sync', signerId: observer, ask: true },
		}],
	} as RuntimeInput);
}

/** Cast an explicit Yes, No, or Abstain director vote into EntityState.proposals. */
export async function submitBoardVote(
	entityId: string,
	signerId: string,
	proposalId: string,
	choice: VoteChoice,
	comment = '',
): Promise<void> {
	const xln = await getXLN();
	const trimmed = comment.trim();
	if (trimmed.length > MAX_VOTE_COMMENT_CHARS) {
		throw new Error(`Vote comment must be at most ${MAX_VOTE_COMMENT_CHARS} characters.`);
	}
	const voter = normalize(signerId);
	const tx: EntityTx = {
		type: 'vote',
		data: {
			proposalId,
			voter,
			choice,
			...(trimmed ? { comment: trimmed } : {}),
		},
	};
	await sendRuntimeInput({
		runtimeTxs: [],
		entityInputs: [{ entityId: xln.toEntityId(entityId), signerId: voter, entityTxs: [tx] }],
	} as RuntimeInput);
}
