import type { EntityTx, RuntimeInput } from '@xln/core/node/api/public/runtime-module';
import {
	buildControlBoardProposalInput,
	type ControlTakeoverBoard,
} from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';
import { getEmbeddedEnv } from '../adapter';
import { sendRuntimeInput } from '../commands';
import { getXLN } from '../xln-loader';
import { hostedJAdapter } from './move';
import { MAX_VOTE_COMMENT_CHARS, type VoteChoice } from './boardroom-view';

export {
	MAX_BOARD_DIRECTORS,
	MAX_VOTE_COMMENT_CHARS,
	parseBoardDraft,
	projectBoardroomProposals,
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

/** Propose a board self-rotation (BOARD_AUTHORITY = 0) to a new 1..15 director board. */
export async function proposeBoardSelfRotation(
	entityId: string,
	signerId: string,
	nextBoard: ControlTakeoverBoard,
): Promise<void> {
	const xln = await getXLN();
	const env = getEmbeddedEnv();
	if (!env) throw new Error('Board self-rotation needs a local runtime.');
	const canonicalId = xln.toEntityId(entityId);
	const voter = normalize(signerId);
	const replica = Array.from(env.state.eReplicas.values()).find(
		candidate => normalize(candidate.state.entityId) === normalize(canonicalId) && normalize(candidate.signerId) === voter,
	);
	if (!replica) throw new Error('Current signer has no local replica of this entity.');
	const encodedBoard = xln.encodeBoard(
		{
			...nextBoard,
			...(replica.state.config.jurisdiction ? { jurisdiction: structuredClone(replica.state.config.jurisdiction) } : {}),
		},
		env,
	);
	const boardHash = normalize(xln.hashBoard(encodedBoard));
	const jadapter = await hostedJAdapter(entityId, voter);
	if (!(await jadapter.entityRegistry.committedBoards(boardHash))) {
		const commitReceipt = await (await jadapter.entityRegistry.commitBoard(encodedBoard)).wait();
		if (commitReceipt?.status !== 1) throw new Error(`BOARD_COMMIT_FAILED:${boardHash}`);
	}
	const actionNonce = BigInt(await jadapter.entityRegistry.boardActionNonces(canonicalId)) + 1n;
	const input = buildControlBoardProposalInput({
		shareholderEntityId: canonicalId,
		signerId: voter,
		targetEntityId: canonicalId,
		newBoardHash: boardHash,
		actionNonce,
		authority: 'board',
	});
	await sendRuntimeInput({ runtimeTxs: [], entityInputs: [input] } as RuntimeInput);
}
