import { useEffect, useState } from 'react';
import {
  derivePqRootFromWalletSeed,
  deriveWalletPqIdentity,
  signMlDsa65,
  signXmssDigest,
  verifyMlDsa65,
  verifyXmssDigest,
  type WalletPqIdentity,
} from '@xln/core/protocol/crypto/pq-crypto';
import { getBytes, keccak256 } from 'ethers';
import { CopyId } from './CopyId';
import { Icon } from './Icons';
import { useApp } from '../runtime/store';
import { shortId } from '../runtime/format';
import { Loading } from './Loading';

type VerificationResult = Readonly<{
  ok: boolean;
  mlDsaMs: number;
  xmssMs: number;
  error?: string;
}>;

type WalletPqPublicSummary = Readonly<{
  epoch: number;
  height: number;
  leafCount: number;
  publicKeyHash: `0x${string}`;
  rootHex: `0x${string}`;
  pubSeedHex: `0x${string}`;
  guardianInitArgs: WalletPqIdentity['guardianInitArgs'];
}>;

function zeroizeIdentitySecrets(derived: WalletPqIdentity): void {
  derived.mlDsa65.secretKey.fill(0);
  derived.hybridKem.secretKey.x25519PrivateKey.fill(0);
  derived.hybridKem.secretKey.mlKemSecretKey.fill(0);
  derived.xmss.secretSeed.fill(0);
}

/**
 * Post-quantum readiness card for the active wallet.
 * Derives public fingerprints locally (immediately zeroizing secret material)
 * and verifies real FIPS 204 ML-DSA-65 and XMSS-Keccak256 signatures using a
 * fresh ephemeral keyset so production XMSS leaves are never consumed.
 */
export function PostQuantumShield() {
  const activeVaultId = useApp(s => s.activeVaultId);
  const vaults = useApp(s => s.vaults);
  const sessionSeeds = useApp(s => s.sessionSeeds);
  const sessionPqRoots = useApp(s => s.sessionPqRoots);
  const toast = useApp(s => s.toast);
  const activeVault = vaults.find(v => v.id === activeVaultId);
  const seed = activeVaultId ? sessionSeeds[activeVaultId] : undefined;
  const storedPqRoot = activeVaultId ? sessionPqRoots[activeVaultId] : undefined;
  const missingBrainVaultRoot = activeVault?.kind === 'brainvault' && !storedPqRoot;
  const pqRootSource = storedPqRoot ? 'BrainVault V1 root' : 'Imported mnemonic seed';

  const [summary, setSummary] = useState<WalletPqPublicSummary | null>(null);
  const [deriving, setDeriving] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [result, setResult] = useState<VerificationResult | null>(null);
  const [deriveError, setDeriveError] = useState<string | null>(null);

  useEffect(() => {
    setResult(null);
    setDeriveError(null);
    if (missingBrainVaultRoot) {
      setSummary(null);
      setDeriving(false);
      setDeriveError('Unlock this wallet with your BrainVault passphrase to restore its canonical V1 Post-Quantum identity.');
      return;
    }
    if (!seed && !storedPqRoot) {
      setSummary(null);
      return;
    }
    let cancelled = false;
    setDeriving(true);
    // Prefer the canonical BrainVault V1 root (per brainvault/docs/spec-v1.md);
    // copy it so zeroizing the working buffer never wipes the live session root.
    const root = storedPqRoot ? new Uint8Array(storedPqRoot) : seed ? derivePqRootFromWalletSeed(seed) : null;
    if (!root) {
      setSummary(null);
      return;
    }
    void deriveWalletPqIdentity(root, { account: 0, epoch: 0, xmssHeight: 6 })
      .then(derived => {
        try {
          if (!cancelled) {
            setSummary({
              epoch: derived.epoch,
              height: derived.xmss.height,
              leafCount: derived.xmss.leafCount,
              publicKeyHash: derived.mlDsa65.publicKeyHash,
              rootHex: derived.xmss.rootHex,
              pubSeedHex: derived.xmss.pubSeedHex,
              guardianInitArgs: derived.guardianInitArgs,
            });
          }
        } finally {
          zeroizeIdentitySecrets(derived);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setSummary(null);
          setDeriveError(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        root.fill(0);
        if (!cancelled) setDeriving(false);
      });
    return () => {
      cancelled = true;
    };
  }, [seed, storedPqRoot, missingBrainVaultRoot]);

  const runSelfTest = async (): Promise<void> => {
    if (!summary) return;
    setVerifying(true);
    setResult(null);
    const ephemeralRoot = new Uint8Array(32);
    crypto.getRandomValues(ephemeralRoot);
    let ephemeral: WalletPqIdentity | null = null;
    try {
      ephemeral = await deriveWalletPqIdentity(ephemeralRoot, { account: 0, epoch: 0, xmssHeight: 4 });
      const challengeBytes = new TextEncoder().encode(`xln-pq-ephemeral-check:${Date.now()}:${ephemeral.xmss.rootHex}`);
      const mlStart = performance.now();
      const mlSig = signMlDsa65(challengeBytes, ephemeral.mlDsa65.secretKey);
      const mlOk = verifyMlDsa65(mlSig, challengeBytes, ephemeral.mlDsa65.publicKey);
      const mlDsaMs = Math.max(0, Math.round(performance.now() - mlStart));

      const digest = getBytes(keccak256(challengeBytes));
      const xmssStart = performance.now();
      const xmssSig = signXmssDigest(ephemeral.xmss, 0, digest);
      const xmssOk = verifyXmssDigest(digest, xmssSig, ephemeral.xmss.root, ephemeral.xmss.pubSeed, ephemeral.xmss.height);
      const xmssMs = Math.max(0, Math.round(performance.now() - xmssStart));

      setResult({ ok: mlOk && xmssOk, mlDsaMs, xmssMs });
      if (mlOk && xmssOk) toast('Both signatures work');
    } catch (error: unknown) {
      setResult({ ok: false, mlDsaMs: 0, xmssMs: 0, error: error instanceof Error ? error.message : String(error) });
    } finally {
      ephemeralRoot.fill(0);
      if (ephemeral) zeroizeIdentitySecrets(ephemeral);
      setVerifying(false);
    }
  };

  const copyGuardianArgs = async (): Promise<void> => {
    if (!summary) return;
    const payload = JSON.stringify(summary.guardianInitArgs, null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      toast('Copied');
    } catch {
      toast('Could not copy', 'danger');
    }
  };

  return (
    <div className="card" data-testid="post-quantum-shield">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <h3 className="caps" style={{ margin: 0 }}>Keys against quantum computers</h3>
        <span className="note" data-testid="pq-hybrid-badge">PQ keys ready · transport upgrade planned</span>
      </div>

      {!seed && !storedPqRoot ? (
        <p className="note" style={{ marginTop: 8 }}>
          Open a wallet on this device to see its post-quantum keys.
        </p>
      ) : deriving ? (
        <Loading rows={3} label="Making your post-quantum keys…" />
      ) : deriveError ? (
        <p className="note issue" style={{ marginTop: 8 }}>{deriveError}</p>
      ) : summary ? (
        <>
          <div className="kv" style={{ marginTop: 8 }}>
            <span className="k">Root source</span>
            <span className="v" style={{ fontWeight: 500 }} data-testid="pq-root-source">{pqRootSource}</span>
          </div>
          <div className="kv">
            <span className="k">ML-DSA-65 key (FIPS 204)</span>
            <span className="v mono" style={{ fontWeight: 400 }} data-testid="pq-mldsa-fingerprint">
              <CopyId value={summary.publicKeyHash} label="ML-DSA-65 public key hash" />
            </span>
          </div>
          <div className="kv">
            <span className="k">XMSS-Keccak256 key</span>
            <span className="v mono" style={{ fontWeight: 400 }} data-testid="pq-xmss-root">
              <CopyId value={summary.rootHex} label="XMSS-Keccak256 Merkle root" />
            </span>
          </div>
          <div className="kv">
            <span className="k">One-time signatures</span>
            <span className="v num">
              {summary.leafCount} · set #{summary.epoch}, tree height {summary.height}
            </span>
          </div>
          <div className="kv">
            <span className="k">Guardian contract (ERC-1271)</span>
            <span className="v faint" style={{ fontWeight: 400 }}>
              You deploy it yourself, with the data below
            </span>
          </div>
          <div className="kv">
            <span className="k">Public seed</span>
            <span className="v mono faint" style={{ fontWeight: 400 }}>{shortId(summary.pubSeedHex, 8, 6)}</span>
          </div>

          {result ? (
            <p
              className={`note${result.ok ? '' : ' issue'}`}
              style={{ marginTop: 12 }}
              data-testid="pq-verify-result"
            >
              {result.ok
                ? `Verified · ML-DSA-65 ${result.mlDsaMs} ms · XMSS-Keccak256 ${result.xmssMs} ms`
                : `Verification failed${result.error ? `: ${result.error}` : ''}`}
            </p>
          ) : null}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            <button
              type="button"
              className="btn primary sm"
              onClick={() => void runSelfTest()}
              disabled={verifying}
              data-testid="pq-verify-button"
            >
              <Icon name="shield" size={14} />
              {verifying ? 'Testing…' : 'Test both signatures'}
            </button>
            <button
              type="button"
              className="btn quiet sm"
              onClick={() => void copyGuardianArgs()}
              data-testid="pq-copy-init-args"
            >
              Copy the guardian data
            </button>
          </div>
          <p className="note" style={{ marginTop: 8 }}>
            You see only public data here. The test makes its own temporary keys and uses none of your one-time signatures.
          </p>
        </>
      ) : null}
    </div>
  );
}
