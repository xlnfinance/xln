import { Signature, TypedDataEncoder, concat, toBeHex } from 'ethers';
import { defaultAccountDisputeConfigForParties } from '../../../account/config/dispute-config';
import { asTokenId } from '../../../account/tx/units';
import { buildCollectiveEntityProposalTx, resolveCanonicalEntityBoardShares } from '../../../entity/auth/authorization';
import { assertSignedEntityCommand, buildUnsignedEntityCommand, materializeEntityCommandTx } from '../../../entity/command';
import { getEntityCommandTypedData, hashEntityCommand, signedEntityCommandTx } from '../../../entity/command/command-codec';
import { generateLazyEntityId } from '../../../entity/factory';
import { EntityCommandRejectionError } from '../../../entity/tx/processing/invariant-errors';
import { sameJurisdictionIdentity } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { requireBoundaryInteger, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { getRuntimeCommandReadiness } from '../../../runtime/replica/lifecycle';
import type { RuntimeReplica } from '../../../runtime/types';
import { HostedWalletRequestError } from './session';

const HEX_32 = /^0x[0-9a-f]{64}$/;
const openAccountKeys = ['entityId', 'targetEntityId', 'tokenId', 'creditAmount'] as const;

export const requireHostedCommandReady = (env: RuntimeReplica): void => {
  const readiness = getRuntimeCommandReadiness(env);
  if (!readiness.ready) throw new HostedWalletRequestError(503, `RUNTIME_COMMAND_NOT_READY:${readiness.reason}`);
};

export const requireHostedWalletHash = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !HEX_32.test(value)) throw new HostedWalletRequestError(400, code);
  return value;
};

export const readHostedWalletSignature = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{128}(?:1b|1c)$/i.test(value)) {
    throw new HostedWalletRequestError(400, code);
  }
  try {
    const { r, s, yParity } = Signature.from(value);
    return concat([r, s, toBeHex(yParity, 1)]);
  } catch {
    throw new HostedWalletRequestError(400, code);
  }
};

/** Match the configured EOA against the current single-signer lazy board and
 * the Runtime's imported stack. Technical Runtime identity is independent.
 */
export const getHostedWalletBindings = (env: RuntimeReplica, wallet: string) =>
  Array.from(env.state.eReplicas.values()).flatMap(replica => {
    const { state } = replica;
    const { config } = state;
    const jurisdiction = config.jurisdiction;
    if (replica.signerId.toLowerCase() !== wallet || config.validators.length !== 1 || !jurisdiction) return [];
    const share = resolveCanonicalEntityBoardShares(config).bySigner.get(wallet);
    if (share !== config.threshold) return [];
    if (generateLazyEntityId([{ name: wallet, weight: share }], share).toLowerCase() !== state.entityId) return [];
    const bound = Array.from(env.state.jReplicas.values()).some(j =>
      sameJurisdictionIdentity(j, jurisdiction)
      && j.contracts?.entityProvider?.toLowerCase() === jurisdiction.entityProviderAddress?.toLowerCase(),
    );
    if (!bound || !jurisdiction.chainId || !jurisdiction.depositoryAddress || !jurisdiction.entityProviderAddress) return [];
    return [{
      replica, jurisdictionName: jurisdiction.name, entityId: state.entityId, chainId: jurisdiction.chainId, boardWeight: share,
      depositoryAddress: jurisdiction.depositoryAddress, entityProviderAddress: jurisdiction.entityProviderAddress,
    }];
  });

const readOpenAccount = (body: Record<string, unknown>, signed: boolean) => {
  let tokenId: ReturnType<typeof asTokenId>;
  try {
    requireExactBoundaryKeys(body, signed ? [...openAccountKeys, 'digest', 'signature'] : openAccountKeys, [],
      'HOSTED_OPEN_ACCOUNT_FIELDS_INVALID');
    tokenId = asTokenId(requireBoundaryInteger(body['tokenId'], 'HOSTED_TOKEN_ID_INVALID', 1));
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_OPEN_ACCOUNT_FIELDS_INVALID');
  }
  const credit = body['creditAmount'];
  if (typeof credit !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(credit)) {
    throw new HostedWalletRequestError(400, 'HOSTED_OPEN_ACCOUNT_CREDIT_INVALID');
  }
  return {
    entityId: requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID'),
    targetEntityId: requireHostedWalletHash(body['targetEntityId'], 'HOSTED_COUNTERPARTY_ID_INVALID'),
    tokenId,
    creditAmount: BigInt(credit),
  };
};

const prepareOpenAccount = (env: RuntimeReplica, wallet: string, input: ReturnType<typeof readOpenAccount>) => {
  const { entityId, targetEntityId } = input;
  const binding = getHostedWalletBindings(env, wallet).find(entry => entry.entityId === entityId);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const { state } = binding.replica;
  if (entityId === targetEntityId || state.accounts.has(targetEntityId)) {
    throw new HostedWalletRequestError(409, 'HOSTED_OPEN_ACCOUNT_NOT_PENDING');
  }
  const localPeer = Array.from(env.state.eReplicas.values()).find(replica => replica.entityId === targetEntityId);
  const peer = env.gossip.getProfile(targetEntityId)?.metadata;
  const peerJurisdiction = localPeer ? localPeer.state.config.jurisdiction : peer?.jurisdiction;
  const peerIsHub = localPeer ? localPeer.state.profile.isHub : peer?.isHub;
  if (typeof peerIsHub !== 'boolean' || !sameJurisdictionIdentity(state.config.jurisdiction, peerJurisdiction)) {
    throw new HostedWalletRequestError(409, 'HOSTED_COUNTERPARTY_STACK_UNAVAILABLE');
  }
  const tx = materializeEntityCommandTx(env, state, {
    type: 'openAccount',
    data: {
      targetEntityId, tokenId: input.tokenId, creditAmount: input.creditAmount,
      disputeConfig: defaultAccountDisputeConfigForParties(entityId, state.profile.isHub, targetEntityId, peerIsHub),
    },
  });
  const command = buildUnsignedEntityCommand(env, state, wallet, [buildCollectiveEntityProposalTx(wallet, [tx])]);
  return { command, replica: binding.replica, digest: hashEntityCommand(command) };
};

export const prepareHostedCommand = (env: RuntimeReplica, wallet: string, body: Record<string, unknown>) => {
  const { command, digest } = prepareOpenAccount(env, wallet, readOpenAccount(body, false));
  return { command, digest, typedData: hostedCommandTypedData(command) };
};

export const hostedCommandTypedData = (command: ReturnType<typeof buildUnsignedEntityCommand>) => {
  const { domain, types, message } = getEntityCommandTypedData(command);
  return TypedDataEncoder.getPayload(domain, types, message);
};

export const requireHostedCommandProof = (
  env: RuntimeReplica, { command, replica, digest }: ReturnType<typeof prepareOpenAccount>, body: Record<string, unknown>,
) => {
  if (body['digest'] !== digest) throw new HostedWalletRequestError(409, 'HOSTED_COMMAND_STALE');
  const signature = readHostedWalletSignature(body['signature'], 'HOSTED_COMMAND_SIGNATURE_INVALID');
  try {
    const signed = assertSignedEntityCommand(env, replica.state, { ...command, signature });
    return signedEntityCommandTx(signed);
  } catch (error) {
    if (!(error instanceof EntityCommandRejectionError)) throw error;
    throw new HostedWalletRequestError(403, 'HOSTED_COMMAND_SIGNATURE_REJECTED');
  }
};

export const verifyHostedCommand = (env: RuntimeReplica, wallet: string, body: Record<string, unknown>) => {
  const intent = readOpenAccount(body, true);
  const prepared = prepareOpenAccount(env, wallet, intent);
  return {
    digest: prepared.digest, replica: prepared.replica, targetEntityId: intent.targetEntityId,
    command: requireHostedCommandProof(env, prepared, body),
  };
};
