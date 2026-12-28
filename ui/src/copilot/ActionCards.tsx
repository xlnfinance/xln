import { useNavigate } from 'react-router-dom';
import type { CopilotAction } from './protocol';
import { resolveClauseHandoff, resolveDraftHandoff } from './simulate';
import { useCopilotStore } from './store';
import { useApp } from '../runtime/store';

/**
 * Renders structured read-only actions extracted from an assistant reply.
 * ZERO signing or submission paths live here: every draft opens the canonical
 * wallet screen for explicit human review and approval.
 */
export function ActionCards({ actions }: { actions: readonly CopilotAction[] }) {
  const navigate = useNavigate();
  const catalog = useApp(s => s.tokenCatalog);
  const setSpotlight = useCopilotStore(s => s.setSpotlight);
  const startWalkthrough = useCopilotStore(s => s.startWalkthrough);

  if (actions.length === 0) return null;

  return (
    <div className="copilot-actions">
      {actions.map((action, index) => {
        if (action.type === 'highlight') {
          return (
            <div key={`hl-${index}`} className="copilot-action" data-testid="copilot-action-highlight">
              <div className="copilot-action-head">
                <span>Highlight: {action.label}</span>
                <span className="faint">Page</span>
              </div>
              {action.note ? <div className="note">{action.note}</div> : null}
              <button
                type="button"
                className="btn"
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
            <div key={`wt-${index}`} className="copilot-action" data-testid="copilot-action-walkthrough">
              <div className="copilot-action-head">
                <span>Guide: {action.title}</span>
                <span className="faint">{action.steps.length} steps</span>
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => startWalkthrough(action.title, action.steps)}
              >
                Start walkthrough
              </button>
            </div>
          );
        }

        if (action.type === 'draft_tx') {
          const handoff = resolveDraftHandoff(action, catalog);
          return (
            <div key={`tx-${index}`} className="copilot-action" data-testid="copilot-action-draft-tx">
              <div className="copilot-action-head">
                <span>Draft: {action.kind.replace('_', ' ')}</span>
                <span className="faint">Read-only</span>
              </div>
              <div className="note">{action.rationale}</div>
              {handoff.missing ? <div className="note" role="status">{handoff.missing}</div> : null}
              <button
                type="button"
                className="btn"
                onClick={() => {
                  // The same screen may be open already: a new visit starts its form from the link.
                  useApp.setState(state => ({ screenVisit: state.screenVisit + 1 }));
                  navigate(handoff.path);
                }}
              >
                {handoff.label}
              </button>
            </div>
          );
        }

        const clause = resolveClauseHandoff(action);
        return (
          <div key={`cl-${index}`} className="copilot-action" data-testid="copilot-action-draft-clause">
            <div className="copilot-action-head">
              <span>Clause draft: {action.contractName}</span>
              <span className="faint">Experimental</span>
            </div>
            <div className="note">{action.rulesSummary}</div>
            <button
              type="button"
              className="btn"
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
