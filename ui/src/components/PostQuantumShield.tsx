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

type VerificationResult = Readonly<{
  ok: boolean;
  mlDsaMs: number;
  xmssMs: number;
  error?: string;
}>;

/**
 * Post-quantum readiness card for the active wallet.
 * Derives public fingerprints and verifies real FIPS 204 ML-DSA-65 and
 * XMSS-Keccak256 signatures locally in the browser; never displays secrets.
 */
export function PostQuantumShield() {
  const activeVaultId = useApp(s => s.activeVaultId);
  const sessionSeeds = useApp(s => s.sessionSeeds);
  const toast = useApp(s => s.toast);
  const seed = activeVaultId ? sessionSeeds[activeVaultId] : undefined;

  const [identity, setIdentity] = useState<WalletPqIdentity | null>(null);
  const [deriving, setDeriving] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [result, setResult] = useState<VerificationResult | null>(null);
  const [deriveError, setDeriveError] = useState<string | null>(null);

  useEffect(() => {
    setResult(null);
    setDeriveError(null);
    if (!seed) {
      setIdentity(null);
      return;
    }
    let cancelled = false;
    setDeriving(true);
    const root = derivePqRootFromWalletSeed(seed);
    void deriveWalletPqIdentity(root, { account: 0, epoch: 0, xmssHeight: 6 })
      .then(derived => {
        if (!cancelled) setIdentity(derived);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setIdentity(null);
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
  }, [seed]);

  const runSelfTest = (): void => {
    if (!identity) return;
    setVerifying(true);
    setResult(null);
    try {
      const challengeBytes = new TextEncoder().encode(`xln-pq-check:${Date.now()}:${identity.xmss.rootHex}`);
      const mlStart = performance.now();
      const mlSig = signMlDsa65(challengeBytes, identity.mlDsa65.secretKey);
      const mlOk = verifyMlDsa65(mlSig, challengeBytes, identity.mlDsa65.publicKey);
      const mlDsaMs = Math.max(0, Math.round(performance.now() - mlStart));

      const digest = getBytes(keccak256(challengeBytes));
      const xmssStart = performance.now();
      const xmssSig = signXmssDigest(identity.xmss, 0, digest);
      const xmssOk = verifyXmssDigest(digest, xmssSig, identity.xmss.root, identity.xmss.pubSeed, identity.xmss.height);
      const xmssMs = Math.max(0, Math.round(performance.now() - xmssStart));

      setResult({ ok: mlOk && xmssOk, mlDsaMs, xmssMs });
      if (mlOk && xmssOk) toast('Post-quantum signatures verified');
    } catch (error: unknown) {
      setResult({ ok: false, mlDsaMs: 0, xmssMs: 0, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setVerifying(false);
    }
  };

  const copyGuardianArgs = async (): Promise<void> => {
    if (!identity) return;
    const payload = JSON.stringify(identity.guardianInitArgs, null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      toast('Guardian init args copied');
    } catch {
      toast('Clipboard unavailable', 'danger');
    }
  };

  return (
    <div className="card" data-testid="post-quantum-shield">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <h3 className="caps" style={{ margin: 0 }}>Post-Quantum Shield</h3>
        <span className="chip" data-testid="pq-hybrid-badge">Hybrid X25519 + ML-KEM-768 ready</span>
      </div>

      {!seed ? (
        <p className="note" style={{ marginTop: 8 }}>
          Unlock a local wallet to inspect its deterministic FIPS 204 ML-DSA-65 fingerprint and XMSS-Keccak256 Merkle root.
        </p>
      ) : deriving ? (
        <p className="note" style={{ marginTop: 8 }}>Deriving post-quantum identity…</p>
      ) : deriveError ? (
        <p className="note st-dispute" style={{ marginTop: 8 }}>{deriveError}</p>
      ) : identity ? (
        <>
          <div className="kv" style={{ marginTop: 8 }}>
            <span className="k">FIPS 204 ML-DSA-65</span>
            <span className="v mono" style={{ fontWeight: 400 }} data-testid="pq-mldsa-fingerprint">
              <CopyId value={identity.mlDsa65.publicKeyHash} label="ML-DSA-65 public key hash" />
            </span>
          </div>
          <div className="kv">
            <span className="k">XMSS-Keccak256 root</span>
            <span className="v mono" style={{ fontWeight: 400 }} data-testid="pq-xmss-root">
              <CopyId value={identity.xmss.rootHex} label="XMSS-Keccak256 Merkle root" />
            </span>
          </div>
          <div className="kv">
            <span className="k">Epoch / OTS leaves</span>
            <span className="v num">
              #{identity.epoch} · {identity.xmss.leafCount} leaves (H={identity.xmss.height})
            </span>
          </div>
          <div className="kv">
            <span className="k">Jurisdiction guardian</span>
            <span className="v faint" style={{ fontWeight: 400 }}>
              ERC-1271 ready · deploy externally when funded
            </span>
          </div>
          <div className="kv">
            <span className="k">Pub seed</span>
            <span className="v mono faint" style={{ fontWeight: 400 }}>{shortId(identity.xmss.pubSeedHex, 8, 6)}</span>
          </div>

          {result ? (
            <p
              className={`note ${result.ok ? 'st-settled' : 'st-dispute'}`}
              style={{ marginTop: 10 }}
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
              onClick={runSelfTest}
              disabled={verifying}
              data-testid="pq-verify-button"
            >
              <Icon name="shield" size={14} />
              {verifying ? 'Verifying…' : 'Verify PQ Signature'}
            </button>
            <button
              type="button"
              className="btn quiet sm"
              onClick={() => void copyGuardianArgs()}
              data-testid="pq-copy-init-args"
            >
              Copy Guardian Init Args
            </button>
          </div>
          <p className="note" style={{ marginTop: 8 }}>
            Public fingerprints only. Secret keys stay in memory and are never printed, copied, or uploaded.
          </p>
        </>
      ) : null}
    </div>
  );
}
