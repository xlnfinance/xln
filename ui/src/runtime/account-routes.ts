import type { getXLN } from './xln-loader';

type WalletRuntime = Awaited<ReturnType<typeof getXLN>>;

// A signed profile may select a direct socket that is still connecting.
// Give it a short head start before signing the first message. A timed-out
// connection still goes through the normal durable outbox and its diagnostics.
export async function prepareAccountRoutes(
  xln: WalletRuntime,
  env: Parameters<WalletRuntime['getP2P']>[0],
  targets: string[],
): Promise<void> {
  if (!targets.length) return;
  await xln.ensureGossipProfiles(env, targets);
  await xln.getP2P(env)?.bootstrapEntityRoutes?.(targets, 750);
}
