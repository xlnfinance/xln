/**
 * One person, one other customer and a Hub that breaks its word, each with its own Runtime, store and socket, on real
 * contracts. The person has exactly 100 USDC, all of it collateral. Only this folder can make a Hub dishonest: core/
 * has no switch for it, and the Hub here is the honest one behind a filter of its messages.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ZeroHash, hexlify } from 'ethers';
import { getSignerPrivateKey } from '../../../account/crypto';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { proposeAccountFrame } from '../../../account/consensus/proposal/propose';
import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';
import { deriveSwapNetAuthorization } from '../../../account/swap/swap-net-authorization';
import { deriveDelta, isLeftEntity } from '../../../account/utils';
import { DEFAULT_SPREAD_DISTRIBUTION, getStaticSwapTokenDimensions } from '../../../books/swap/types';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { loadStartProof, resolveStoredDisputeStartNonce } from '../../../entity/tx/handlers/dispute/start-evidence';
import { prepareSignedBatch } from '../../../hanko/batch';
import { signEntityHashes } from '../../../hanko/signing';
import { createEmptyBatch, type JBatch } from '../../../jurisdiction/machine/batch';
import type { AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import { safeStringify } from '../../../protocol/serialization';
import { deliveryAccepted } from '../../../protocol/payments/delivery-result';
import {
  createRecoveryNetwork, openRecoveryAccount, recoveryReplica, type RecoveryActor,
} from '../../../scenarios/payments/htlc-recovery-network';
import { bootScenario } from '../../../scenarios/harness/boot';
import { advanceScenarioPastDisputeTimeout, processJEvents, readScenarioJurisdictionUnix } from '../../../scenarios/harness/helpers';
import { resolveDbPath } from '../../../node/storage/runtime-db-path';
import {
  buildPersistedRuntimeRecording, closeInfraDb, closeRuntimeDb, createEmptyEnv, importRuntimeRecoveryRecording, loadEnvFromDB, processRuntime,
} from '../../../runtime';
import { getLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import type { RuntimeEntityInputsEnvelope } from '../../../runtime/types';
import type { EntityTx } from '../../../types/entity-tx';
import { startLocalChain } from '../../helpers/jurisdiction/local-chain';

type LocalChain = Awaited<ReturnType<typeof startLocalChain>>;

export const USDC = 1;
export const usdc = (whole: number): bigint => BigInt(whole) * 1_000_000n;
export const MINE = usdc(100);
export const WETH = 2;
export const milliWeth = (count: number): bigint => BigInt(count) * 10n ** 15n;

/** What the Hub does with a message before it leaves. `undefined` is silence. */
type Mischief = (to: RecoveryActor, message: RuntimeEntityInputsEnvelope) => RuntimeEntityInputsEnvelope | undefined;

export const openEvilStand = async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-evil-hub-'));
  const saved = {
    XLN_DB_PATH: process.env['XLN_DB_PATH'], XLN_RDB_ROOT: process.env['XLN_RDB_ROOT'], XLN_REJECT_FAIL_FAST: process.env['XLN_REJECT_FAIL_FAST'],
  };
  // As in production: what a peer sends wrongly is logged and dropped, not kept for another try.
  process.env['XLN_REJECT_FAIL_FAST'] = '0';
  process.env['XLN_DB_PATH'] = root;
  process.env['XLN_RDB_ROOT'] = join(root, 'rdb');
  const release = (): void => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  };
  let chain: LocalChain | undefined;
  try {
    chain = await startLocalChain(31337);
    // The name of the folder is new every time. A port returns, and with it the store of an earlier stand would.
    return await buildStand(chain, `evil-hub-${basename(root)}`, release);
  } catch (error) {
    chain?.process.kill('SIGKILL');
    release();
    throw error;
  }
};

const buildStand = async (chain: LocalChain, seed: string, release: () => void) => {
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'evil-hub', signerIds: ['1'], storageEnabled: true, rpcUrl: chain.rpcUrl,
    runtimeReplica: createEmptyEnv(seed),
  });
  env.state.jReplicas.get(jurisdiction.name)!.rpcs = [jurisdiction.address];
  env.state.timestamp = (await readScenarioJurisdictionUnix(jadapter)) * 1_000;
  const network = await createRecoveryNetwork(env, jadapter, jurisdiction);
  const { hub, alice: person, bob: other, actors } = network;

  const honest = hub.env.infrastructure!.directEntityInputsDispatch!;
  const sent: { to: RecoveryActor; message: RuntimeEntityInputsEnvelope }[] = [];
  let mischief: Mischief = (_to, message) => message;
  const send = (to: RecoveryActor, message: RuntimeEntityInputsEnvelope) => honest(to.signer, structuredClone(message));
  const filterHub = (): void => {
    hub.env.infrastructure!.directEntityInputsDispatch = (runtimeId, message, timestamp) => {
      const to = actors.find(actor => actor.signer === runtimeId);
      if (!to) throw new Error(`EVIL_HUB_RECIPIENT_UNKNOWN:${runtimeId}`);
      sent.push({ to, message: structuredClone(message) });
      const changed = mischief(to, structuredClone(message));
      // A dishonest Hub tells its own Runtime that the message is on its way.
      return changed ? honest(runtimeId, changed, timestamp) : deliveryAccepted('P2P_DIRECT_DELIVERED');
    };
  };
  filterHub();
  /** From now on nothing that the person says leaves the wallet. */
  const mutePerson = (): void => {
    person.env.infrastructure!.directEntityInputsDispatch = () => deliveryAccepted('P2P_DIRECT_DELIVERED');
  };

  const account = (owner: RecoveryActor, peer: RecoveryActor): AccountReplica => {
    const found = recoveryReplica(owner).state.accounts.get(peer.id);
    if (!found) throw new Error(`EVIL_HUB_ACCOUNT_MISSING:${owner.id}:${peer.id}`);
    return found;
  };
  /** The money of `owner` in its Account with the Hub, and how much of it is collateral. */
  const money = (owner: RecoveryActor = person, tokenId = USDC) => {
    const delta = account(owner, hub).state.deltas.get(tokenId);
    if (!delta) return { total: 0n, secured: 0n };
    const { outCollateral, outPeerCredit } = deriveDelta(delta, isLeftEntity(owner.id, hub.id));
    return { total: outCollateral + outPeerCredit, secured: outCollateral };
  };
  const act = (actor: RecoveryActor, ...entityTxs: EntityTx[]) =>
    processRuntime(actor.env, [{ entityId: actor.id, signerId: actor.signer, entityTxs }]);
  /** Every named side works, reads the chain and lets a second pass, until `ready`. */
  const until = async (label: string, ready: () => boolean | Promise<boolean>, working = actors, rounds = 150, advanceMs = 250): Promise<void> => {
    for (let round = 0; !(await ready()); round += 1) {
      if (round === rounds) throw new Error(`EVIL_HUB_TIMEOUT:${label}`);
      for (const actor of working) {
        await actor.adapter.pollNow?.();
        // When another actor runs on the real clock (advanceMs === 0), advancing synthetically drifts past the 30 s skew limit.
        actor.env.state.timestamp = advanceMs === 0 ? Math.max(actor.env.state.timestamp, Date.now()) : actor.env.state.timestamp + advanceMs;
        await processRuntime(actor.env);
      }
      await Bun.sleep(5);
    }
  };
  const rounds = async (count: number, working = actors): Promise<void> => {
    let left = count;
    await until('rounds', () => left-- === 0, working);
  };
  const agrees = (customer: RecoveryActor): boolean => {
    const [own, peer] = [account(customer, hub), account(hub, customer)];
    return !own.pendingFrame && !peer.pendingFrame && own.currentFrame.stateHash === peer.currentFrame.stateHash;
  };
  const payFromHub = (to: RecoveryActor, amount: bigint) => act(hub, { type: 'directPayment', data: {
    targetEntityId: to.id, tokenId: USDC, amount, route: [hub.id, to.id], deliveryMode: 'direct',
  } });
  /** The newest state that the peer signed for `owner`, by default the person for the Hub. The owner keeps it for later. */
  const keepState = (owner = hub, peer = person): JBatch['disputeStarts'][number] => {
    const { state } = recoveryReplica(owner);
    const own = account(owner, peer);
    const proof = loadStartProof(state, state, own, peer.id, owner.env.state);
    if (!proof) throw new Error('EVIL_HUB_STATE_UNSIGNED');
    return {
      counterentity: peer.id, nonce: resolveStoredDisputeStartNonce(own, proof.proofBodyHash).signedNonce,
      proposerIsLeft: proof.proposerIsLeft, proofbodyHash: proof.proofBodyHash, initialProofbody: proof.initialProofbody,
      watchSeed: String(proof.initialProofbody.watchSeed), sig: proof.counterpartyHanko,
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZeroHash,
    };
  };
  /** `signer`, by default the Hub, signs a batch by hand and sends it around its own Runtime. */
  const hubBatch = async (part: Partial<JBatch>, signer = hub): Promise<void> => {
    const signed = await signBatch(part, signer);
    await hub.adapter.processBatch(signer.id, signed.encodedBatch, signed.hankoData, signed.nextNonce);
  };
  const signBatch = async (part: Partial<JBatch>, signer: RecoveryActor) =>
    prepareSignedBatch(
      { ...createEmptyBatch(), ...part }, signer.id, hexlify(getSignerPrivateKey(signer.env, signer.signer)), BigInt(hub.adapter.chainId),
      hub.adapter.addresses.depository, BigInt(await hub.adapter.depository.entityNonces(signer.id)),
    );
  /** The chain stops taking blocks until `mineRace`, which puts the batch of the Hub before everything that waits. */
  const holdBlocks = (): Promise<unknown> => hub.adapter.provider.send('evm_setAutomine', [false]);
  const waitingTransactions = async (): Promise<number> => Number((await hub.adapter.provider.send('txpool_status', []) as { pending: string }).pending);
  const mineRace = async (part: Partial<JBatch>): Promise<(number | null)[]> => {
    const { encodedBatch, hankoData, nextNonce } = await signBatch(part, hub);
    await hub.adapter.depository.connect(hub.adapter.signer).getFunction('processBatch').send(
      hub.id, encodedBatch, hankoData, nextNonce, { gasLimit: 6_000_000n, maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 10n ** 11n },
    );
    await hub.adapter.provider.send('evm_mine', []);
    const block = await hub.adapter.provider.getBlock('latest');
    const statuses = await Promise.all(block!.transactions.map(async hash => (await hub.adapter.provider.getTransactionReceipt(hash))!.status));
    await hub.adapter.provider.send('evm_setAutomine', [true]);
    return statuses;
  };
  const snapshot = (): AccountReplica => forkAccountReplicaShell(account(hub, person));
  /** Another frame of the Hub on top of `base`, valid and signed in every part, with work of its choice. */
  const signFrame = async (base: AccountReplica, txs: AccountTx[], by = hub): Promise<AccountInput> => {
    const draft = { ...forkAccountReplicaShell(base), mempool: txs };
    const proposed = await proposeAccountFrame(
      createAccountConsensusContext(by.env, recoveryReplica(by).state), draft, by.env.state.timestamp, recoveryReplica(by).state.lastFinalizedJHeight,
    );
    if (!proposed.ok || proposed.outcome !== 'proposed') throw new Error(`EVIL_HUB_FRAME_NOT_BUILT:${safeStringify(proposed)}`);
    const [frameHanko, disputeHanko] = await signEntityHashes(by.env, by.id, by.signer, proposed.hashesToSign.map(({ hash }) => hash));
    const input = structuredClone(proposed.accountInput);
    if (input.kind !== 'ack_frame') throw new Error('EVIL_HUB_FRAME_KIND');
    input.proposal.frameHanko = frameHanko!;
    if (input.proposal.disputeHanko && disputeHanko) input.proposal.disputeHanko.hanko = disputeHanko;
    return input;
  };
  /** The same message with other work in its frame, signed again by the Hub. */
  const resign = async (input: AccountInput, change: (txs: AccountTx[]) => AccountTx[]): Promise<AccountInput> => {
    if (input.kind !== 'ack_frame') throw new Error('EVIL_HUB_FRAME_KIND');
    const frame = { ...input.proposal.frame, accountTxs: change(input.proposal.frame.accountTxs) };
    frame.stateHash = computeFrameHash(frame);
    const [frameHanko] = await signEntityHashes(hub.env, hub.id, hub.signer, [frame.stateHash]);
    return { ...input, proposal: { ...input.proposal, frame, frameHanko: frameHanko! } };
  };
  const sendAccountInput = (data: AccountInput) => send(person, {
    sourceRuntimeId: hub.signer, sourceRuntimeHeight: hub.env.state.height, sourceRuntimeTimestamp: hub.env.state.timestamp,
    entityInputs: [{ runtimeId: person.signer, entityId: person.id, signerId: person.signer, entityTxs: [{ type: 'accountInput', data }] }],
  });
  /** The Hub trades WETH, and the other customer has WETH to sell. */
  const openMarket = async (): Promise<void> => {
    await hub.adapter.debugFundReserves(hub.id, WETH, milliWeth(1_000));
    await act(hub, { type: 'initOrderbookExt', data: {
      name: 'Evil Hub', spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION, referenceTokenId: USDC, usdQuoteAuthorityEntityId: hub.id, minTradeSize: 0n,
    } }, { type: 'extendCredit', data: { counterpartyEntityId: other.id, tokenId: WETH, amount: milliWeth(1_000) } });
    await act(person, { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: WETH, amount: milliWeth(1_000) } });
    await until('the market is open', () => agrees(person) && agrees(other) && account(person, hub).state.deltas.has(WETH) &&
      account(other, hub).state.deltas.has(WETH) && (recoveryReplica(hub).state.reserves.get(WETH) ?? 0n) > 0n);
  };
  const offer = (owner: RecoveryActor, offerId: string, give: [number, bigint], want: [number, bigint]) => act(owner, {
    type: 'placeSwapOffer', data: {
      counterpartyEntityId: hub.id, offerId, giveTokenId: give[0], giveAmount: give[1], wantTokenId: want[0], wantAmount: want[1],
      ...getStaticSwapTokenDimensions(give[0], want[0]), ...deriveSwapNetAuthorization(want[1], 1),
    },
  });
  const passTime = async (unixSeconds: number, working: RecoveryActor[]): Promise<void> => {
    for (const actor of working) await advanceScenarioPastDisputeTimeout(actor.env, hub.adapter, unixSeconds);
  };
  const backup = (owner = person) => buildPersistedRuntimeRecording(owner.env, { signers: [{
    index: 0, derivationIndex: 0, address: owner.signer, name: 'Owner', entityId: owner.id, jurisdiction: jurisdiction.name,
  }] });
  /** The owner, by default the person, stops and starts again from its own store, or loses it and restores `copy`. */
  const reopen = async (copy?: Awaited<ReturnType<typeof backup>>, owner = person): Promise<void> => {
    const store = resolveDbPath(owner.env);
    const clock = await readScenarioJurisdictionUnix(hub.adapter);
    await owner.adapter.close();
    await closeRuntimeDb(owner.env);
    await closeInfraDb(owner.env);
    if (copy) {
      for (const name of readdirSync(dirname(store)).filter(file => file.startsWith(basename(store)))) {
        rmSync(join(dirname(store), name), { recursive: true, force: true });
      }
    }
    const opened = copy ? await importRuntimeRecoveryRecording(copy, owner.seed) : await loadEnvFromDB(owner.signer, owner.seed);
    if (!opened) throw new Error('EVIL_HUB_STORE_MISSING');
    opened.scenarioMode = true;
    opened.quietRuntimeLogs = true;
    opened.state.timestamp = clock * 1_000;
    const adapter = getLiveJAdapter(opened, jurisdiction.name);
    if (!adapter) throw new Error('EVIL_HUB_WATCHER_MISSING');
    owner.env = opened;
    owner.adapter = adapter;
    if (owner === hub) {
      network.bindHub();
      filterHub();
    } else network.bindPeer(owner, network.clients[0]!);
    adapter.startWatching(opened);
    await processJEvents(opened);
  };
  const close = async (): Promise<void> => {
    await network.close();
    chain.process.kill('SIGKILL');
    release();
  };

  await act(hub, { type: 'setHubConfig', data: { routingFeePPM: 0, baseFee: 0n } });
  await openRecoveryAccount(person, hub, actors);
  await openRecoveryAccount(hub, other, actors);
  await act(other, { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: USDC, amount: usdc(500) } });
  await until('credit for payments to the other customer', () => agrees(other) && account(other, hub).currentHeight > 2);
  await network.shareProfiles();
  await hub.adapter.debugFundReserves(hub.id, USDC, usdc(1_000));
  await until('the Hub sees its reserve', () => (recoveryReplica(hub).state.reserves.get(USDC) ?? 0n) === usdc(1_000));
  await act(hub, { type: 'r2c', data: { counterpartyId: person.id, tokenId: USDC, amount: MINE } }, { type: 'j_broadcast', data: {} });
  await until('collateral', () => agrees(person) && account(person, hub).state.deltas.get(USDC)?.collateral === MINE &&
    account(hub, person).state.deltas.get(USDC)?.collateral === MINE);
  return {
    hub, person, other, sent, send, backup, reopen, mutePerson, holdBlocks, waitingTransactions, mineRace, keepState, hubBatch, snapshot, signFrame, resign, sendAccountInput, openMarket, offer, account, money, act, until, rounds, agrees, payFromHub, passTime, close, network,
    be: (next: Mischief): void => { mischief = next; },
    reserve: (owner: RecoveryActor, tokenId = USDC): Promise<bigint> => hub.adapter.getReserves(owner.id, tokenId),
    now: (): Promise<number> => readScenarioJurisdictionUnix(hub.adapter),
  };
};

export type EvilStand = Awaited<ReturnType<typeof openEvilStand>>;
