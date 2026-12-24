import { BRAINVAULT_V1_SPEC_ID } from '../../../brainvault/src/core';
import { sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import type {
  RuntimeAdapterBrainVaultProgress,
  RuntimeAdapterBrainVaultResult,
  RuntimeAdapterEntitySummary,
} from '@xln/core/node/api/runtime-adapter/types';
import type { connectRemote } from './adapter';
import type { BrainvaultWork } from './brainvault';
import { knownHubRole } from './financial/roles';
import { hubOpeningTxs, sendEntity, type Stack } from './hosted';
import { stackMoney } from './money-asset';
import { useApp } from './store';
import { waitFor } from './tx';
import type { WalletSetup } from './wallet-setup';

type NodeAdapter = Awaited<ReturnType<typeof connectRemote>>;

/** The node derives and keeps the keys. This browser sends the passphrase and receives only the public receipt. */
export async function deriveNodeOwner(
  adapter: NodeAdapter, name: string, passphrase: string, { factor, shardCount, multiplier = 1 }: BrainvaultWork,
  signal: AbortSignal, onProgress: (progress: RuntimeAdapterBrainVaultProgress) => void,
): Promise<RuntimeAdapterBrainVaultResult> {
  const receipt = await adapter.deriveBrainVault({
    specId: BRAINVAULT_V1_SPEC_ID,
    name,
    passphrase,
    shardInput: shardCount >= 6 ? shardCount : factor,
    shardCount,
    ...(multiplier > 1 ? { multiplier } : {}),
    workers: 256,
  }, { signal, onProgress });
  if (receipt.specId !== BRAINVAULT_V1_SPEC_ID || receipt.shardCount !== shardCount) throw new Error('BRAINVAULT_NODE_RESULT_SPEC_MISMATCH');
  return receipt;
}

/** The Entity that this node signs for. A node has one owner. */
export async function readNodeOwner(adapter: NodeAdapter, entityId?: string): Promise<RuntimeAdapterEntitySummary> {
  const summaries = await adapter.read<RuntimeAdapterEntitySummary[]>('entities', entityId ? { entityId } : undefined);
  const owner = summaries.find(entry => entry.signerId && entry.runtimeId?.toLowerCase() === adapter.runtimeId.toLowerCase()
    && (!entityId || entry.entityId === entityId));
  if (!owner) throw new Error('BRAINVAULT_NODE_OWNER_NOT_SERVED');
  return owner;
}

/** A node runs on one network, so the questions about networks and hubs name no other one. */
export const onNodeNetwork = (stack: Stack): Stack => ({
  ...stack,
  jurisdictions: [stack.jurisdiction],
  hubs: stack.hubs.filter(hub => sameJurisdictionIdentity(hub, stack.jurisdiction)),
});

/** Gives the owner their public name and opens the chosen Accounts, with the same terms as the web wallet. */
export async function applyNodeSetup(adapter: NodeAdapter, stack: Stack, setup: WalletSetup, owner: RuntimeAdapterEntitySummary): Promise<void> {
  const { entityId, signerId } = owner;
  if (!signerId || !sameJurisdictionIdentity(owner.jurisdiction, stack.jurisdiction)) throw new Error('NODE_OWNER_ON_ANOTHER_NETWORK');
  await waitFor(() => useApp.getState().commandReady, 'the node to accept commands', 60_000);
  await sendEntity(entityId, signerId, [
    { type: 'profile-update', data: { profile: { entityId, name: setup.name, bio: '', website: '' } } },
  ]);
  const { toast } = useApp.getState();
  const money = stackMoney(stack, stack.jurisdiction.key);
  for (const hub of stack.hubs.filter(entry => setup.hubIds.includes(entry.entityId))) {
    try {
      if (!money) throw new Error('This network names no dollar asset. Open the account from Home and choose the currency.');
      // The opening credit depends on the signed role, and a new node may still be fetching the profile of the hub.
      await waitFor(async () => {
        const known = await adapter.read<RuntimeAdapterEntitySummary[]>('entities', { entityId: hub.entityId });
        return knownHubRole(hub.entityId, known) === true;
      }, `the profile of ${hub.name}`, 30_000, 500);
      await sendEntity(entityId, signerId, hubOpeningTxs(setup, hub, money));
    } catch (error) {
      // The other hubs do not wait for it. Home offers to open it again.
      toast(`The account with ${hub.name} did not open. ${error instanceof Error ? error.message : String(error)}`, 'danger');
    }
  }
}
