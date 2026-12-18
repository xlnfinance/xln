import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { MANAGE, PageHead } from '../components/PageHead';
import { GraphInspector } from '../components/inspector/GraphInspector';
import { DatabaseInspector } from '../components/inspector/DatabaseInspector';
import { ReplicaInspector } from '../components/inspector/ReplicaInspector';
import '../components/inspector/inspector.css';

type InspectorTab = 'graph' | 'db' | 'replicas';

export function Inspector() {
  const navigate = useNavigate();
  const [tab, setTab] = useState<InspectorTab>('graph');
  return (
    <div className="screen fade-in" data-testid="pro-inspector-screen">
      <PageHead
        title="Pro Inspector"
        parent={MANAGE}
        eyebrow="Diagnostics & Observer"
        sub="Network topology graph, IndexedDB / WAL binary inspector, replicas, and bytecode headroom."
        actions={
          <button type="button" className="btn quiet sm" onClick={() => navigate('/settings#consensus')}>
            Consensus
          </button>
        }
      />
      <div className="segc" role="group" aria-label="Inspector tabs" style={{ marginBottom: 16 }}>
        <button type="button" className={tab === 'graph' ? 'active' : ''} onClick={() => setTab('graph')} data-testid="inspector-tab-graph">
          Network Graph
        </button>
        <button type="button" className={tab === 'db' ? 'active' : ''} onClick={() => setTab('db')} data-testid="inspector-tab-db">
          Database &amp; WAL
        </button>
        <button type="button" className={tab === 'replicas' ? 'active' : ''} onClick={() => setTab('replicas')} data-testid="inspector-tab-replicas">
          Replicas &amp; Solvency
        </button>
      </div>
      {tab === 'graph' ? <GraphInspector /> : tab === 'db' ? <DatabaseInspector /> : <ReplicaInspector />}
    </div>
  );
}
