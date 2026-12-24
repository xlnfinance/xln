import { Wallet } from 'ethers';
import { deriveInitialBoardSeed } from '@xln/core/runtime/registration/entity-creation/crypto';
import { assertBoardConsents, parseFormationBoard, signBoardConsent, type BoardConsentRequest } from './board-consent';
import { WalletCommandsPausedError } from '../commands';
import { assertFormationNetwork, type BoardDirectorDraft } from './boardroom-view';
import { isTronChainId } from '@xln/core/node/api/public/runtime-module';
import { getAdapter, getEmbeddedEnv, requireAdapter } from '../adapter';
import { getXLN } from '../xln-loader';
import { useApp } from '../store';
import { derivePrivateKey, runtimeIdForSeed, walletSignerIndex } from '../keys';

export { parseFormationBoard };
export type BoardApproval = { request: BoardConsentRequest; signatures: string[] };
export type FormationForm = {
  network: string;
  signerId: string;
  name: string;
  directors: BoardDirectorDraft[];
  quorum: string;
  approval: BoardApproval | null;
};
export type FormationDraft = {
  approval: BoardApproval | null;
  directors: readonly BoardDirectorDraft[];
  thresholdText: string;
  name: string;
  jurisdiction: string;
  signerId: string;
};

export async function confirmBoardSeat(
  request: BoardConsentRequest,
  network: string,
  signerId: string,
): Promise<string> {
  const state = useApp.getState();
  const seed = state.activeVaultId ? state.sessionSeeds[state.activeVaultId] : undefined;
  const chain = getEmbeddedEnv()?.state.jReplicas.get(network);
  const registry = chain?.contracts?.entityRegistry;
  if (!seed || !chain?.chainId || !registry) throw new Error('Unlock your wallet and select a connected network.');
  const index = walletSignerIndex(seed, signerId, network);
  if (index === null) throw new Error('Unlock the invited wallet on this network.');
  const context = { chainId: chain.chainId, registry, signerId };
  return signBoardConsent(request, context, new Wallet(derivePrivateKey(seed, index)));
}

export async function formEntity(
  draft: FormationDraft,
): Promise<{ entityId: string; imported: boolean; transactionHash: string }> {
  // Freeze the exact ordered seats and approvals before yielding to the owner lane.
  const { jurisdiction: jurisdictionRef, thresholdText } = draft;
  const directors = draft.directors.map(({ address, weight }) => ({ address, weight }));
  const approval = draft.approval && structuredClone(draft.approval);
  const name = draft.name.trim();
  if (!name || name.length > 256) throw new Error('Enter a name with 1 to 256 characters.');
  const localSignerId = draft.signerId.trim().toLowerCase();
  const { members, threshold } = parseFormationBoard(localSignerId, directors, thresholdText);
  const env = getEmbeddedEnv();
  if (!env) throw new Error('Create entities on the device hosting this runtime.');
  const state = useApp.getState();
  const seed = state.activeVaultId ? state.sessionSeeds[state.activeVaultId] : undefined;
  if (!seed) throw new Error('Unlock your wallet first.');
  const adapter = requireAdapter();
  if (adapter.runtimeId.toLowerCase() !== runtimeIdForSeed(seed))
    throw new Error('The connected runtime does not belong to this wallet.');
  const network = env.state.jReplicas.get(jurisdictionRef);
  if (!network?.chainId) throw new Error('Choose a connected network.');
  assertFormationNetwork(network.chainId, members.length);
  if (isTronChainId(Number(network.chainId))) {
    throw new Error('Registered entities are not supported on this network.');
  }
  if (!network.contracts?.depository || !network.contracts?.entityRegistry) {
    throw new Error('This network has no configured xln contracts.');
  }
  // Backups re-derive every signer from the seed and the network; one they cannot prove stops all later backups.
  const signerIndex = walletSignerIndex(seed, localSignerId, network.name);
  if (signerIndex === null)
    throw new Error('This signing address does not belong to your wallet on the selected network.');
  const { chainId } = network;
  const registry = network.contracts.entityRegistry;
  const xln = await getXLN();
  await adapter.ensureOwnerCommandLane();
  const current = useApp.getState();
  const chain = env.state.jReplicas.get(jurisdictionRef);
  if (
    getAdapter() !== adapter ||
    getEmbeddedEnv() !== env ||
    !state.activeVaultId ||
    current.activeVaultId !== state.activeVaultId ||
    current.sessionSeeds[state.activeVaultId] !== seed ||
    chain?.chainId !== chainId ||
    chain?.contracts?.entityRegistry !== registry
  ) {
    throw new Error('RUNTIME_SESSION_CHANGED');
  }
  if (!adapter.commandReady) throw new WalletCommandsPausedError(adapter.commandReadyReason ?? 'not-ready');
  if (members.length > 1) {
    if (!approval) throw new Error('Request approval from each additional signer.');
    const board = { name, signerId: localSignerId, directors, thresholdText, chainId, registry };
    assertBoardConsents(approval.request, board, approval.signatures);
  }
  const entitySeed = deriveInitialBoardSeed(xln.canonicalEntitySeed(seed), { chainId, registry, name, members, threshold });
  xln.prewarmNumericSigners(seed, [String(signerIndex + 1)]);
  // The registry records the board hash. Seat consent is enforced by this wallet.
  const result = await adapter.registerNumberedEntities({
    jurisdictionRef,
    payerSignerId: localSignerId,
    entities: [
      {
        name,
        profileName: name,
        validators: members,
        threshold: BigInt(threshold),
        localSignerId,
        entitySeed,
      },
    ],
  });
  const entity = result.entities[0];
  if (!entity) throw new Error('Registration returned no entity.');
  return { entityId: entity.entityId, imported: entity.imported, transactionHash: result.transactionHash };
}
