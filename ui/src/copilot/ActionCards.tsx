import { useNavigate } from 'react-router-dom';
import type { CopilotAction } from './protocol';
import { resolveClauseHandoff, resolveDraftHandoff } from './simulate';
import { useCopilotStore } from './store';

/**
 * Renders structured read-only actions extracted from an assistant reply.
 * ZERO signing or submission paths live here: every draft opens the canonical
 * wallet screen for explicit human review and approval.
 */
export function ActionCards({ actions }: { actions: readonly CopilotAction[] }) {
  const navigate = useNavigate();
  const setSpotlight = useCopilotStore(s => s.setSpotlight);
  const startWalkthrough = useCopilotStore(s => s.startWalkthrough);

  if (actions.length === 0) return null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {actions.map((action, index) => {
        if (action.type === 'highlight') {
          return (
            <div key={`hl-${index}`} className="copilot-action-card" data-testid="copilot-action-highlight">
              <div className="copilot-action-head">
                <span>Highlight: {action.label}</span>
              </div>
              {action.note ? <div className="note">{action.note}</div> : null}
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setSpotlight({
                    target: action.target,
                    label: action.label,
                    ...(action.route ? { route: action.route } : {}),
                    ...(action.note ? { note: action.note } : {}),
                  });
                }}
              >
                Point at it on page
              </button>
            </div>
          );
        }

        if (action.type === 'walkthrough') {
          return (
            <div key={`wt-${index}`} className="copilot-action-card" data-testid="copilot-action-walkthrough">
              <div className="copilot-action-head">
                <span>Guide: {action.title}</span>
                <span className="faint">{action.steps.length} steps</span>
              </div>
              <button
                type="button"
                className="btn sm"
                onClick={() => startWalkthrough(action.title, action.steps)}
              >
                Start walkthrough
              </button>
            </div>
          );
        }

        if (action.type === 'draft_tx') {
          const handoff = resolveDraftHandoff(action);
          return (
            <div key={`tx-${index}`} className="copilot-action-card" data-testid="copilot-action-draft-tx">
              <div className="copilot-action-head">
                <span>Draft: {action.kind.replace('_', ' ')}</span>
                <span className="faint">Read-only</span>
              </div>
              <div className="note">{action.rationale}</div>
              <button
                type="button"
                className="btn sm"
                onClick={() => navigate(handoff.path, handoff.state ? { state: handoff.state } : undefined)}
              >
                {handoff.label}
              </button>
            </div>
          );
        }

        const clause = resolveClauseHandoff(action);
        return (
          <div key={`cl-${index}`} className="copilot-action-card" data-testid="copilot-action-draft-clause">
            <div className="copilot-action-head">
              <span>Clause draft: {action.contractName}</span>
              <span className="faint">Experimental</span>
            </div>
            <div className="note">{action.rulesSummary}</div>
            <button
              type="button"
              className="btn sm"
              onClick={() => navigate(clause.path, clause.state ? { state: clause.state } : undefined)}
            >
              {clause.label}
            </button>
          </div>
        );
      })}
    </div>
  );
}
