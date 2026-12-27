import { useNavigate, useSearchParams } from 'react-router-dom';
import { MORE, PageHead } from '../components/PageHead';
import { GraphInspector } from '../components/inspector/GraphInspector';
import { DatabaseInspector } from '../components/inspector/DatabaseInspector';
import { ReplicaInspector } from '../components/inspector/ReplicaInspector';
import '../components/inspector/inspector.css';

type InspectorTab = 'graph' | 'db' | 'replicas';

export function Inspector() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab');
  const tab: InspectorTab = rawTab === 'db' || rawTab === 'replicas' ? rawTab : 'graph';
  const setTab = (nextTab: InspectorTab) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', nextTab);
    if (nextTab !== 'db') {
      next.delete('view');
      next.delete('node');
      next.delete('height');
    }
    setSearchParams(next, { replace: false });
  };
  return (
    <div className="screen fade-in" data-testid="pro-inspector-screen">
      <PageHead
        title="Inspector"
        parent={MORE}
        actions={
          <button type="button" className="btn quiet sm" onClick={() => navigate('/settings#consensus')}>
            Consensus
          </button>
        }
      />
      <div className="segc" role="group" aria-label="Inspector tabs" style={{ marginBottom: 16 }}>
        <button type="button" className={tab === 'graph' ? 'active' : ''} onClick={() => setTab('graph')} data-testid="inspector-tab-graph">
          Network graph
        </button>
        <button type="button" className={tab === 'db' ? 'active' : ''} onClick={() => setTab('db')} data-testid="inspector-tab-db">
          Stored data
        </button>
        <button type="button" className={tab === 'replicas' ? 'active' : ''} onClick={() => setTab('replicas')} data-testid="inspector-tab-replicas">
          State and contracts
        </button>
      </div>
      {tab === 'graph' ? <GraphInspector /> : tab === 'db' ? <DatabaseInspector /> : <ReplicaInspector />}
    </div>
  );
}
