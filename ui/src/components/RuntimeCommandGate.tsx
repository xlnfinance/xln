import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { loadRuntimeIncident, type IncidentLookup } from '@xln/frontend/lib/debug/runtime-incident';
import { getEmbeddedEnv } from '../runtime/adapter';
import { networkFault } from '../runtime/chain-catchup';
import { ACCESS_ENDED, accessEndedSentence, haltSentence } from '../runtime/commands';
import { useApp } from '../runtime/store';
import './runtime-command-gate.css';

/** A new outage/target mounts fresh evidence; an earlier incident cannot look current. */
function IncidentEvidence({ runtimeId }: { runtimeId: string }) {
  const [result, setResult] = useState<IncidentLookup | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    // Use the serving orchestrator, never forward a remote daemon capability.
    // The registry independently authorizes every request.
    void loadRuntimeIncident(window.location.origin, runtimeId, controller.signal).then(
      value => {
        if (!controller.signal.aborted) setResult(value);
      },
      error => {
        if (!controller.signal.aborted)
          setResult({ status: 'error', error: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => controller.abort();
  }, [runtimeId]);
  return (
    <div>
      {result?.status === 'found' ? (
        <>
          <span>{result.code}</span> <code data-testid="runtime-command-gate-incident">{result.fingerprint}</code>
        </>
      ) : result?.status === 'error' ? (
        <span data-testid="runtime-command-gate-incident-unavailable">
          Incident registry unavailable · {result.error}
        </span>
      ) : result?.status === 'not-found' ? (
        <span data-testid="runtime-command-gate-incident-pending">Root incident is not indexed yet</span>
      ) : (
        <span>Resolving root incident…</span>
      )}{' '}
      <a href="/tools#network">Network tools</a>
    </div>
  );
}

/** Readiness comes only from the Runtime adapter; journal evidence never enables commands. */
export function RuntimeCommandGate() {
  const ready = useApp(s => s.commandReady);
  const reason = useApp(s => s.commandReadyReason);
  const entityId = useApp(s => s.activeEntityId);
  const runtimeId = useApp(s => s.operatorRuntimeId);
  const chainSync = useApp(s => s.chainSync);
  if (!entityId || ready) return null;
  const syncing = reason === 'j-catchup' && getEmbeddedEnv();
  // An ordinary sync is no fault, nor are the moments before and after it: the network banner shows its progress.
  if (syncing && !networkFault(syncing, entityId, chainSync)) return null;
  const halted = reason === 'HALTED_REQUIRES_OPERATOR';
  if (reason === ACCESS_ENDED) {
    return (
      <aside className="notice runtime-command-gate" data-testid="runtime-command-gate" role="status">
        <strong>Open the wallet again</strong>
        <span data-testid="runtime-command-gate-reason">{accessEndedSentence()}</span>
      </aside>
    );
  }
  return (
    <aside className="notice runtime-command-gate" data-testid="runtime-command-gate" role="status">
      <strong>{syncing ? 'Payments on this network are paused' : 'Runtime paused · financial actions disabled'}</strong>
      <span data-testid="runtime-command-gate-reason">
        {halted ? haltSentence()
          : syncing ? 'The network notice at the top of the wallet says why and what to do.'
          : reason || 'readiness unavailable'}
      </span>
      {halted && getEmbeddedEnv() && (
        <button type="button" className="btn sm" onClick={() => window.location.reload()}>Reload wallet</button>
      )}
      {reason === 'j-catchup' && <Link to="/settings#networks">Review RPCs for every network</Link>}
      {runtimeId && <IncidentEvidence key={`${runtimeId}|${reason}`} runtimeId={runtimeId} />}
    </aside>
  );
}
