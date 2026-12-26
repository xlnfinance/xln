import { useEffect } from 'react';
import { Trash2 } from 'lucide-react';
import { CopilotWorkspace } from '../copilot/CopilotWorkspace';
import { useCopilotStore } from '../copilot/store';
import '../copilot/copilot.css';

export function Copilot() {
  const threads = useCopilotStore(s => s.threads);
  const activeThreadId = useCopilotStore(s => s.activeThreadId);
  const selectThread = useCopilotStore(s => s.selectThread);
  const createThread = useCopilotStore(s => s.createThread);
  const deleteThread = useCopilotStore(s => s.deleteThread);
  const setMode = useCopilotStore(s => s.setMode);

  useEffect(() => {
    setMode('full');
  }, [setMode]);

  return (
    <div className="screen" style={{ maxWidth: 'none' }} data-testid="copilot-screen">
      <div className="copilot-page">
        <aside className="copilot-threads" aria-label="Conversations">
          <button type="button" className="btn sm" onClick={() => createThread()}>
            New chat
          </button>
          <div className="copilot-thread-list">
            {threads.map(item => (
              <div key={item.id} className="copilot-thread-item">
                <button
                  type="button"
                  className={item.id === activeThreadId ? 'active' : ''}
                  onClick={() => selectThread(item.id)}
                >
                  {item.title}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  aria-label="Delete conversation"
                  onClick={() => deleteThread(item.id)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </div>
        </aside>
        <CopilotWorkspace variant="full" />
      </div>
    </div>
  );
}
