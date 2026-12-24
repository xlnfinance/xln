import type { RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import type { ReviewedBoardInvitation } from '@xln/core/runtime/registration/entity-creation/board-invitation';
import { prepareAccountRoutes } from '../account-routes';
import { getAdapter, getEmbeddedEnv } from '../adapter';
import { sendRuntimeInput } from '../commands';
import { getXLN } from '../xln-loader';

export type { ReviewedBoardInvitation };

/** A device invitation carries a sealed secret; a request to approve a board does not. */
export function isDeviceInvitation(text: string): boolean {
  try {
    return Object.hasOwn(JSON.parse(text), 'secret');
  } catch {
    return false;
  }
}

async function localWallet(): Promise<{ env: RuntimeReplica; xln: Awaited<ReturnType<typeof getXLN>> }> {
  const env = getEmbeddedEnv();
  if (!env) throw new Error('Connect devices on the device that hosts this wallet.');
  return { env, xln: await getXLN() };
}

/** Directors and observers whose devices are not connected here. Only the wallet's own host can invite them. */
export async function listOtherBoardDevices(entityId: string): Promise<string[]> {
  const env = getEmbeddedEnv();
  return env ? (await getXLN()).listInvitableSigners(env, entityId) : [];
}

/** Seal the organization's secret to the device of this director or observer. */
export async function inviteBoardDevice(entityId: string, seatSignerId: string): Promise<string> {
  const { env, xln } = await localWallet();
  await prepareAccountRoutes(xln, env, [xln.generateLazyEntityId([seatSignerId], 1n)]);
  return xln.createBoardInvitation(env, entityId, seatSignerId);
}

export async function reviewDeviceInvitation(text: string): Promise<ReviewedBoardInvitation> {
  const { env, xln } = await localWallet();
  return xln.reviewBoardInvitation(env, text);
}

/** Join. The Runtime then asks every other seat for what it already holds. */
export async function joinBoardDevice(text: string): Promise<ReviewedBoardInvitation> {
  const expectedAdapter = getAdapter() ?? undefined;
  const { env, xln } = await localWallet();
  await prepareAccountRoutes(xln, env, xln.reviewBoardInvitation(env, text).peerEntityIds);
  const review = xln.reviewBoardInvitation(env, text);
  await sendRuntimeInput(review.input, { expectedAdapter });
  return review;
}
