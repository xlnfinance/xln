/**
 * Watchtower recovery: the wallet's side of the promise the tour makes.
 *
 * A tower keeps an encrypted copy of this runtime's latest signed pages. It
 * only ever sees a lookup key derived from the seed, the ciphertext and its
 * size; the key that opens the bundle never leaves this device. Every
 * cryptographic step comes from the canonical runtime module (bundle build,
 * bundle encryption, the owner message a tower verifies); this file only holds
 * the wallet-local parts: which towers the person picked and the HTTP call.
 *
 */
import { siteOrigin } from '@xln/core/support/site-origin';
import { compareWithCopy } from '@xln/core/node/storage/recovery/bundle/compare';
import { buildTowerRequestUrl } from '@xln/core/node/storage/recovery/discovery/tower-http';
import type { RuntimeRecoveryCandidate } from '@xln/core/node/storage/recovery/discovery/types';
import { verifyTowerReceipt } from '@xln/core/node/watchtower/client';
import type {
  EncryptedRuntimeRecoveryBundleV1,
  RuntimeRecoveryBundleV1,
  RuntimeReplica,
  TowerAppointmentV1,
  TowerReceiptV1,
  XLNModule,
} from '@xln/core/node/api/public/runtime-module';
import type { RuntimeRecoverySignerV1 } from '@xln/core/node/storage/recovery/bundle/types';
import { withRuntimeCommittedRead } from '@xln/core/runtime/frame/lifecycle/writer-lock';
import { isDemoNetwork } from '@xln/frontend/lib/config/demo-accounts';
import { Wallet, ZeroHash } from 'ethers';
import { derivePrivateKey, walletSignerIndex } from './keys';
import { requireBackupCapacity, requireBackupTransportCapacity } from './backup-size';
import { copyBeforeReset, recoveryDiscoveryError } from './recovery-failure';

/** `tower`: an encrypted copy leaves this device. `local`: nothing does. */
export type RecoveryMode = 'tower' | 'local';
export type RecoveryConfig = { mode: RecoveryMode; towers: string[] };

/** What the tower says about itself before we trust it with anything. */
export type TowerHealth = {
  towerId: string;
  signerAddress: string;
  /** False while the tower is red, for example without fee money. It keeps encrypted copies all the same. */
  answersDisputes: boolean;
  maxStoredBytesPerLookupKey: number;
  maxAppointmentBytes: number;
  lookupKeys: number;
  sweepEnabled: boolean;
  pushEnabled: boolean;
  pushSender: string;
};

/** What the tower says it actually holds for us, read back from the tower, not from our own hopes. */
export type TowerCoverage = {
  url: string;
  protecting: boolean;
  height: number;
  storedBytes: number;
  storedAt: number;
  error: string | null;
};

const STORAGE_KEY = 'xln-ui-recovery';
const EMPTY: RecoveryConfig = { mode: 'local', towers: [] };

function validateRecovery(value: unknown): RecoveryConfig {
  if (
    !value ||
    typeof value !== 'object' ||
    !('mode' in value) ||
    !('towers' in value) ||
    (value.mode !== 'tower' && value.mode !== 'local') ||
    !Array.isArray(value.towers) ||
    !value.towers.every(url => typeof url === 'string') ||
    (value.mode === 'tower' && value.towers.length === 0)
  )
    throw new Error('RECOVERY_CONFIG_INVALID');
  return { mode: value.mode, towers: value.towers.map(normalizeTowerUrl) };
}

const readAll = (): Record<string, RecoveryConfig> => {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === null) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('RECOVERY_CONFIG_INVALID');
  return Object.fromEntries(Object.entries(parsed).map(([id, value]) => [id, validateRecovery(value)]));
};

export function readRecovery(vaultId: string | null): RecoveryConfig {
  return vaultId ? (readAll()[vaultId] ?? EMPTY) : EMPTY;
}

/** Towers receiving backups now. "This device only" keeps the list but uploads nothing, so an old copy there is not protection. */
export function activeTowers(vaultId: string | null): string[] {
  const { mode, towers } = readRecovery(vaultId);
  return mode === 'tower' ? towers : [];
}

export function saveRecovery(vaultId: string, config: RecoveryConfig): RecoveryConfig {
  const next = validateRecovery(config);
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readAll(), [vaultId]: next }));
  return next;
}

export function normalizeTowerUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Type the address of a tower first.');
  const parsed = URL.canParse(trimmed) ? new URL(trimmed) : null;
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:'))
    throw new Error('A tower address starts with https://');
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * The tower this network offers by default. A public host serves its own tower;
 * on a local stack there is no always-on tower to assume, so the person names
 * one (the dev stand runs its own on 127.0.0.1:9100).
 */
export function defaultTowerUrl(): string {
  const site = siteOrigin();
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(site).hostname) ? '' : site;
}

export function towerRequestUrl(towerUrl: string, towerPath: string): string {
  return buildTowerRequestUrl(towerUrl, towerPath, window.location.href);
}

const TOWER_REQUEST_TIMEOUT_MS = 10_000;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

const withFetchTimeout = async <T>(
  url: string,
  init: RequestInit,
  read: (response: Response, signal: AbortSignal) => Promise<T>,
  timeoutMs = TOWER_REQUEST_TIMEOUT_MS,
): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return await read(response, controller.signal);
  } finally {
    clearTimeout(timer);
  }
};

export async function towerHealth(towerUrl: string, timeoutMs = TOWER_REQUEST_TIMEOUT_MS): Promise<TowerHealth> {
  const { response, payload } = await withFetchTimeout(
    towerRequestUrl(towerUrl, '/api/tower/healthz'),
    { method: 'GET', headers: { accept: 'application/json' } },
    async (res, signal) => {
      // Any other web server answers with a page, not with JSON: that is "not a tower", not a parser error.
      const body = asRecord(
        await res.json().catch((err: unknown) => {
          if (signal.aborted) throw err;
          return null;
        }),
      );
      return { response: res, payload: body };
    },
    timeoutMs,
  ).catch((cause: unknown) => {
    throw new Error(`BACKUP_TOWER_UNREACHABLE:${String(cause)}`);
  });
  if (payload['service'] !== 'xln-watchtower')
    throw new Error(`This address did not answer as a tower (HTTP ${response.status}).`);
  return {
    towerId: String(payload['towerId'] || 'tower'),
    answersDisputes: payload['ok'] === true,
    maxStoredBytesPerLookupKey: Number(payload['maxStoredBytesPerLookupKey']),
    maxAppointmentBytes: Number(payload['maxAppointmentBytes']),
    signerAddress: String(payload['signerAddress'] || ''),
    lookupKeys: Number(asRecord(payload['stats'])['lookupCount'] || 0),
    sweepEnabled: asRecord(payload['sweep'])['enabled'] === true,
    pushEnabled: asRecord(payload['pushWake'])['enabled'] === true,
    pushSender: String(asRecord(payload['pushWake'])['sender'] || 'unknown'),
  };
}

/** The blind name our backups live under at every tower: keccak(runtimeId, seed). The tower learns nothing else. */
export function recoveryLookupKey(xln: XLNModule, runtimeId: string, seed: string): string {
  return xln.deriveRuntimeRecoveryLookupKey(runtimeId, seed);
}

/** Ask the tower what it holds for us. `protecting` is the tower's own answer, never our optimism. */
export async function readTowerCoverage(
  towerUrl: string,
  lookupKey: string,
  timeoutMs = TOWER_REQUEST_TIMEOUT_MS,
): Promise<TowerCoverage> {
  const empty = { url: towerUrl, protecting: false, height: 0, storedBytes: 0, storedAt: 0 };
  try {
    const { response, payload } = await withFetchTimeout(
      towerRequestUrl(towerUrl, '/api/recovery/discover'),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lookupKey }),
      },
      async res => ({ response: res, payload: asRecord(await res.json()) }),
      timeoutMs,
    );
    if (!response.ok || payload['ok'] !== true) {
      if (payload['error'] === 'TOWER_BUNDLE_NOT_FOUND') return { ...empty, error: null };
      throw new Error(String(payload['error'] || `HTTP_${response.status}`));
    }
    const receipt = asRecord(payload['latestReceipt']);
    return {
      ...empty,
      protecting: payload['available'] === true,
      height: Number(receipt['height'] || 0),
      storedBytes: Number(receipt['storedBytes'] || 0),
      storedAt: Number(receipt['storedAt'] || 0),
      error: null,
    };
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Who this runtime signs as, with the HD account index each address actually
 * came from. The wallet uses account 0 for the home jurisdiction and the
 * jurisdiction-derived index elsewhere (`hosted.ts`), so the index is proved by
 * re-deriving the address rather than assumed: a wrong index would restore into
 * a different identity.
 */
export function recoverySigners(env: RuntimeReplica, seed: string): RuntimeRecoverySignerV1[] {
  const signers: RuntimeRecoverySignerV1[] = [];
  for (const replica of env.state.eReplicas.values()) {
    const address = String(replica.signerId).toLowerCase();
    if (signers.some(signer => signer.address === address)) continue;
    const jurisdiction = String(replica.state?.config?.jurisdiction?.name || '').trim();
    const derivationIndex = walletSignerIndex(seed, address, jurisdiction);
    if (derivationIndex === null) throw new Error(`RECOVERY_SIGNER_DERIVATION_UNKNOWN:${address}`);
    signers.push({
      index: signers.length,
      derivationIndex,
      address,
      name: jurisdiction ? `Signer on ${jurisdiction}` : `Signer ${signers.length + 1}`,
      entityId: String(replica.entityId).toLowerCase(),
      ...(jurisdiction ? { jurisdiction } : {}),
    });
  }
  return signers;
}

/**
 * One signed snapshot of the runtime at its committed tip, taken under the
 * Runtime's own committed-read lease so the checkpoint and its journal frame
 * belong to the same height. The frame is read back from disk: a backup never
 * runs ahead of what this device would open after a crash.
 */
export function snapshotTip(xln: XLNModule, env: RuntimeReplica, seed: string): Promise<RuntimeRecoveryBundleV1 | null> {
  return withRuntimeCommittedRead(env, async () => {
    const height = Math.max(0, Math.floor(Number(env.state.height || 0)));
    if (height <= 0 || env.state.eReplicas.size === 0) return null;
    const frame = await xln.readPersistedFrameJournal(env, height, { includeRuntimeMachine: false });
    if (!frame) throw new Error(`RECOVERY_TIP_JOURNAL_MISSING:${height}`);
    return xln.buildRuntimeRecoveryBundle(env, {
      signers: recoverySigners(env, seed),
      meta: { label: 'xln wallet', activeSignerIndex: 0, loginType: 'manual', createdAt: Date.now() },
      kind: 'snapshot',
      frames: [frame],
    });
  });
}

export async function encryptTip(
  xln: XLNModule,
  env: RuntimeReplica,
  seed: string,
): Promise<EncryptedRuntimeRecoveryBundleV1 | null> {
  const bundle = await snapshotTip(xln, env, seed);
  return bundle ? xln.encryptRuntimeRecoveryBundle(bundle, seed) : null;
}

/** What a tower keeps for these keys. Only `none` proves that there is nothing. */
export type HeldCopy =
  | { state: 'copy'; copy: RuntimeRecoveryCandidate; copies: readonly RuntimeRecoveryCandidate[] }
  /** Made before the reset with these keys, so nobody can go on from it. */
  | { state: 'before-reset'; reason: string; bundleHash: string }
  /** `newer-app`: opens with these keys, but not in this version. `broken`: not from the owner of these keys. */
  | { state: 'none' | 'silent' | 'newer-app' | 'broken'; reason: string };

export const discoverAtTower = (xln: XLNModule, seed: string, url: string, signal?: AbortSignal) =>
  xln.discoverRuntimeRecoveryCandidates(seed, { towers: [{ url }], crypto: xln, pageUrl: window.location.href, signal });

export async function copyAtTower(xln: XLNModule, seed: string, url: string, signal?: AbortSignal): Promise<HeldCopy> {
  const result = await discoverAtTower(xln, seed, url, signal);
  if (result.candidates.length > 0) {
    const copies = [...result.candidates].sort((a, b) => (b.runtimeHeight - a.runtimeHeight) || (b.createdAt - a.createdAt));
    const newest = copies[0];
    if (newest) return { state: 'copy', copy: newest, copies };
  }
  const reason = recoveryDiscoveryError(result).message;
  const { failures } = result;
  const bundleHash = copyBeforeReset(reason);
  if (bundleHash) return { state: 'before-reset', reason, bundleHash };
  if (failures.length > 0 && failures.every(failure => failure.category === 'ExpectedEmpty')) return { state: 'none', reason };
  if (failures.some(failure => failure.code === 'RECOVERY_BUNDLE_UNREADABLE')) return { state: 'newer-app', reason };
  return { state: failures.some(failure => failure.category === 'Contradiction') ? 'broken' : 'silent', reason };
}

type Chain = { name: string; chainId?: number; contracts?: { depository?: string } };

/**
 * A test network that was started again has other contracts, so the Accounts of the earlier one exist nowhere. A network
 * with real money keeps its old contracts, and an old copy may still be the way to the money in them.
 */
export function fromEndedTestnet({ metadataBundle }: RuntimeRecoveryCandidate, chains: readonly Chain[]): boolean {
  const saved = metadataBundle.checkpoint?.['jReplicas'];
  if (!Array.isArray(saved)) return false;
  const old = (saved as Array<[string, Chain]>).map(([, chain]) => chain);
  if (![old, chains].every(network => isDemoNetwork(network.map(chain => chain.chainId)))) return false;
  return old.some(({ name, chainId, contracts }) => {
    const now = chains.find(chain => chain.chainId === chainId || chain.name === name)?.contracts?.depository?.toLowerCase();
    return Boolean(now && contracts?.depository && now !== contracts.depository.toLowerCase());
  });
}

/** The appointment a tower verifies: the ciphertext plus the owner's signature over its envelope. */
async function buildBackupAppointment(
  xln: XLNModule,
  runtimeId: string,
  seed: string,
  encrypted: EncryptedRuntimeRecoveryBundleV1,
  replaces: string,
): Promise<TowerAppointmentV1> {
  const signedAt = Date.now();
  const message = xln.buildTowerAppointmentOwnerMessage(
    runtimeId,
    'blind_backup',
    encrypted.lookupKey,
    0,
    encrypted,
    signedAt,
    undefined,
    replaces,
  );
  const signature = await new Wallet(derivePrivateKey(seed, 0)).signMessage(message);
  return {
    type: 'tower_appointment',
    version: 1,
    towerMode: 'blind_backup',
    lookupKey: encrypted.lookupKey,
    slot: 0,
    bundle: encrypted,
    replaces,
    ownerProof: { runtimeId, signedAt, signature },
  };
}

/** Why a tower keeps its own copy instead of the state of this device. */
export type TowerFinding =
  /** Another device went on, alone (`newer`) or while this one did too (`split`). The copy was made at `createdAt`. */
  | { state: 'newer' | 'split'; createdAt: number }
  | { state: 'newer-app' | 'broken' };

/** When a copy was made, as a person reads it. */
export const madeOn = ({ createdAt }: { createdAt: number }): string =>
  new Date(createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

/** What happened, where the money is, and what to do now. */
export function findingText(finding: TowerFinding): string {
  switch (finding.state) {
    case 'newer':
      return `This wallet was used on another device on ${madeOn(finding)}. The backup tower keeps that newer state, and this device does not have it yet. Load it before you pay from here.`;
    case 'split':
      return `This wallet was used on two devices at the same time. Each of them has changes that the other one does not have. Both states are kept: this one here, and the other one, of ${madeOn(finding)}, at the backup tower. Save a backup file of this device now.`;
    case 'newer-app':
      return 'A newer version of this app wrote the copy at the backup tower. This device is not backed up there. Update the app, or save a backup file.';
    case 'broken':
      return 'The backup tower returned a copy that does not belong to this wallet. This device is not backed up there. Save a backup file, or add another tower.';
  }
}

export type BackupResult = {
  url: string;
  receipt: TowerReceiptV1 | null;
  finding: TowerFinding | null;
  error: string | null;
};

export function assertBackupTowerReceipt(
  raw: unknown,
  expected: { height: number; bundleHash: string },
): TowerReceiptV1 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('TOWER_RECEIPT_MISSING');
  }
  const receipt = raw as Record<string, unknown>;
  const receivedHeight = receipt['height'];
  if (typeof receivedHeight !== 'number' || !Number.isSafeInteger(receivedHeight) || receivedHeight !== expected.height) {
    throw new Error(`TOWER_RECEIPT_HEIGHT_MISMATCH:expected=${expected.height}:received=${String(receivedHeight)}`);
  }
  const expectedHash = expected.bundleHash.trim().toLowerCase();
  const rawHash = receipt['bundleHash'];
  if (typeof rawHash !== 'string') {
    throw new Error(`TOWER_RECEIPT_HASH_MISMATCH:expected=${expectedHash}:received=non-string`);
  }
  const receiptHash = rawHash.trim().toLowerCase();
  if (!expectedHash || !receiptHash || receiptHash !== expectedHash) {
    throw new Error(`TOWER_RECEIPT_HASH_MISMATCH:expected=${expectedHash}:received=${receiptHash || 'missing'}`);
  }
  return raw as TowerReceiptV1;
}

/** Null when the tower's newest copy is not the one that `replaces` names. It then keeps what it has. */
async function putBackup(
  xln: XLNModule,
  seed: string,
  url: string,
  encrypted: EncryptedRuntimeRecoveryBundleV1,
  replaces: string,
): Promise<TowerReceiptV1 | null> {
  const appointment = await buildBackupAppointment(xln, encrypted.runtimeId, seed, encrypted, replaces);
  const body = JSON.stringify(appointment);
  const health = await towerHealth(url);
  requireBackupCapacity(new TextEncoder().encode(JSON.stringify(encrypted)).byteLength, health.maxStoredBytesPerLookupKey);
  requireBackupTransportCapacity(new TextEncoder().encode(body).byteLength, health.maxAppointmentBytes);
  const { response, payload } = await withFetchTimeout(
    towerRequestUrl(url, '/api/tower/appointment'),
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    },
    async (res, signal) => ({
      response: res,
      payload: asRecord(
        await res.json().catch((err: unknown) => {
          if (signal.aborted) throw err;
          throw new Error(`Recovery service returned an invalid response (HTTP ${res.status}).`);
        }),
      ),
    }),
  );
  const refusal = String(payload['error'] || `HTTP_${response.status}`);
  if (refusal.startsWith('TOWER_BACKUP_NOT_NEWEST')) return null;
  if (!response.ok || payload['ok'] !== true) throw new Error(refusal);
  assertBackupTowerReceipt(payload['receipt'], { height: encrypted.height, bundleHash: encrypted.bundleHash });
  return verifyTowerReceipt(payload['receipt'], appointment, health.signerAddress);
}

/**
 * The tower holds a copy that this wallet did not name. It is replaced only by a state that is behind it nowhere, and
 * the state that was compared is exactly the state that is sent.
 */
async function replaceHeldCopy(
  xln: XLNModule,
  env: RuntimeReplica,
  seed: string,
  url: string,
): Promise<TowerReceiptV1 | TowerFinding> {
  const held = await copyAtTower(xln, seed, url);
  if (held.state === 'silent') throw new Error(held.reason);
  if (held.state === 'newer-app' || held.state === 'broken') return { state: held.state };
  const here = await snapshotTip(xln, env, seed);
  if (!here) throw new Error('RECOVERY_TIP_MISSING');
  let replaces = ZeroHash;
  if (held.state === 'before-reset') replaces = held.bundleHash;
  if (held.state === 'copy') {
    // Nobody can go on from the copy of an ended test network, so it would only block every backup of this one.
    const standing = fromEndedTestnet(held.copy, [...env.state.jReplicas.values()]) ? 'covered' : compareWithCopy(held.copy.tipBundle, here);
    if (standing !== 'covered') return { state: standing, createdAt: held.copy.createdAt };
    replaces = held.copy.encryptedBundles.at(-1)?.bundleHash ?? ZeroHash;
  }
  // A tower that refuses its own newest copy, too, keeps no backup of this device, whatever its reason is.
  return (await putBackup(xln, seed, url, await xln.encryptRuntimeRecoveryBundle(here, seed), replaces)) ?? { state: 'broken' };
}

/**
 * Send the latest committed recovery snapshot to each tower. `replaces` names the copy that this state grew out of,
 * per tower. Returns one row per tower, so the screen can show exactly which of them accepted it; a tower that
 * keeps another copy, or refuses, is reported, never swallowed.
 */
export async function backupToTowers(
  xln: XLNModule,
  env: RuntimeReplica,
  seed: string,
  towers: string[],
  replaces: (url: string, height: number) => string,
): Promise<BackupResult[]> {
  if (towers.length === 0) return [];
  const encrypted = await encryptTip(xln, env, seed);
  if (!encrypted) return [];
  return Promise.all(
    towers.map(async (url): Promise<BackupResult> => {
      const row = { url, receipt: null, finding: null, error: null };
      try {
        const answer = (await putBackup(xln, seed, url, encrypted, replaces(url, encrypted.height)))
          ?? (await replaceHeldCopy(xln, env, seed, url));
        return 'state' in answer ? { ...row, finding: answer } : { ...row, receipt: answer };
      } catch (error) {
        return { ...row, error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
}
