import { compareWithCopy, type CopyStanding } from '@xln/core/node/storage/recovery/bundle/compare';
import { clearWalletState } from '../../../frontend/src/lib/utils/control/resetBrowserData';
import { getEmbeddedEnv, lockEmbeddedRuntime } from './adapter';
import { backupFile, isBackupFile, WRONG_BACKUP_FILE } from './backup-file';
import { assertNetworkGoesOn, reopenVault, setManualGateFlag } from './hosted';
import { runtimeIdForSeed } from './keys';
import { copyAtTower, normalizeTowerUrl, snapshotTip, type HeldCopy } from './recovery';
import { copyBeforeReset } from './recovery-failure';
import type { RuntimeRecoveryCandidate } from './restore';
import { useApp } from './store';
import { getXLN } from './xln-loader';

/** Where a copy of the open wallet comes from. The tower may be one that this device does not know yet. */
export type CopySource = { tower: string } | { file: File };

function openWallet() {
  const { vaults, activeVaultId, sessionSeeds } = useApp.getState();
  const vault = vaults.find(entry => entry.id === activeVaultId);
  const seed = vault && sessionSeeds[vault.id];
  const env = getEmbeddedEnv();
  if (!vault || !seed || !env) throw new Error('Unlock this wallet on this device first.');
  return { vault, seed, env };
}

export async function findCopy(source: CopySource): Promise<HeldCopy> {
  const { seed } = openWallet();
  const xln = await getXLN();
  if ('tower' in source) return copyAtTower(xln, seed, normalizeTowerUrl(source.tower));
  try {
    const copy = await xln.parseRuntimeRecoveryCandidateFile(seed, await source.file.text(), {
      sourceLabel: source.file.name, crypto: xln,
    });
    return { state: 'copy', copy, copies: [copy] };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    if (reason.startsWith('RECOVERY_BACKUP_')) throw cause;
    const bundleHash = copyBeforeReset(reason);
    if (bundleHash) return { state: 'before-reset', reason, bundleHash };
    return { state: reason.startsWith('RECOVERY_BUNDLE_UNREADABLE') ? 'newer-app' : 'broken', reason };
  }
}

/** How a copy stands against the open wallet at this moment. */
export async function standingOf(copy: RuntimeRecoveryCandidate): Promise<CopyStanding> {
  const { seed, env } = openWallet();
  assertNetworkGoesOn(copy);
  const here = await snapshotTip(await getXLN(), env, seed);
  return here ? compareWithCopy(copy.tipBundle, here) : 'newer';
}

/**
 * Go on from a newer copy of the open wallet. The wallet stops first, as it does for a second tab, so the state that
 * is compared and saved is exactly the state that is replaced. Whatever fails before that leaves it as it was.
 */
export async function loadNewerState(copy: RuntimeRecoveryCandidate): Promise<CopyStanding | 'kept'> {
  const { vault, seed, env } = openWallet();
  const xln = await getXLN();
  assertNetworkGoesOn(copy);
  // The whole copy has to open in memory while the state that it replaces still exists.
  await xln.restoreEnvFromRecoveryBundles(copy.bundles, { runtimeSeed: seed, runtimeId: String(env.runtimeId), readOnly: true });
  const show = (step: string): void => useApp.setState({ replacing: { step } });
  show('Closing this wallet safely');
  setManualGateFlag();
  try {
    const atRest: { answer: CopyStanding | 'kept' | null; failure: unknown } = { answer: null, failure: null };
    // A hub that is further than this device never answers its last change. That change is in the saved file.
    await lockEmbeddedRuntime(async drained => {
      try {
        const here = await snapshotTip(xln, drained, seed);
        const [replica] = drained.state.eReplicas.values();
        const standing = here ? compareWithCopy(copy.tipBundle, here) : 'newer';
        const file = here && replica && backupFile(await xln.encryptRuntimeRecoveryBundle(here, seed), replica.entityId);
        atRest.answer = standing === 'newer' && file && !(await handedOver(file)) ? 'kept' : standing;
      } catch (cause) {
        atRest.failure = cause;
      }
      if (atRest.answer !== 'newer') return show('Opening your wallet');
      show('Loading the newer state');
      return () => clearWalletState(runtimeIdForSeed(seed));
    }, { parkPeerFrames: true });
    await reopenVault(vault, seed, atRest.answer === 'newer' ? copy : undefined);
    if (atRest.answer === null)
      throw atRest.failure ?? new Error('The wallet was closed before the copy could be compared. Nothing changed.');
    return atRest.answer;
  } finally {
    useApp.setState({ replacing: null });
  }
}

/** A download can be blocked or cancelled without a word, so the person shows the file before anything is replaced. */
const handedOver = (file: ReturnType<typeof backupFile>): Promise<boolean> =>
  new Promise(resolve => {
    file.download();
    useApp.setState({
      replacing: {
        step: 'Save one file first',
        file: {
          name: file.fileName,
          download: file.download,
          check: async chosen => {
            if (!(await isBackupFile(chosen, file))) throw new Error(WRONG_BACKUP_FILE);
            resolve(true);
          },
          keep: () => resolve(false),
        },
      },
    });
  });
