import { formatDelaySeconds, type CorporatePassport } from '../../runtime/financial/ownership-activation';

type Terms = Pick<CorporatePassport, 'controlDelay' | 'dividendDelay' | 'foundationDelay'>;

// EntityRegistry._defaultArticles uses foundationDelay = 0 (sovereign by default); entities may opt in to >= 60 days (5,184,000s).
export const OPT_IN_FOUNDATION_DELAY_SECONDS = 5_184_000n;
const defaults: Terms = { controlDelay: 86400n, dividendDelay: 259200n, foundationDelay: 0n };

export function Charter({ terms = defaults }: { terms?: Terms }) {
  return (
    <div className="formation-charter" data-testid="entity-charter">
      <h3 className="caps">{terms === defaults ? 'Initial charter' : 'Current charter'}</h3>
      <p className="note">Who can replace the board, strongest first</p>
      <ol className="authority-order" aria-label="Who can replace the board, strongest first" data-testid="authority-order">
        <li><b>C</b> Control</li>
        <li><b>B</b> Board</li>
        <li><b>D</b> Dividend</li>
        <li><b>F</b> Foundation</li>
      </ol>
      <p className="note">Waiting periods. The board has the one of Control.</p>
      <dl>
        <div>
          <dt>Control</dt>
          <dd>{formatDelaySeconds(terms.controlDelay)}</dd>
        </div>
        <div>
          <dt>Dividend</dt>
          <dd>{formatDelaySeconds(terms.dividendDelay)}</dd>
        </div>
        <div>
          <dt>Foundation</dt>
          <dd>{formatDelaySeconds(terms.foundationDelay)}</dd>
        </div>
      </dl>
      <p className="note">
        C decides who is on the board. D carries the economic rights. B is the board itself: its seats and their votes.
      </p>
      <p className="note" data-testid="share-supply">
        C and D each start with 100 billion shares in the organization’s treasury. Supply is fixed.
        One billion is 1% of a full class. Voting power depends on shares in circulation.
      </p>
      {terms.foundationDelay > 0n && (
        <p className="note">
          F is this network’s Foundation, entity #1. Its board proposals have the lowest priority.
        </p>
      )}
      {terms === defaults && (
        <details className="charter-guide" data-testid="delaware-checklist">
          <summary>Planning a Delaware corporation?</summary>
          <p>
            Keep the company’s legal records separate from this public board. Never enter addresses or private documents
            here.
          </p>
          <ul>
            <li>
              Check the name, purpose, registered office and agent, and incorporator with the{' '}
              <a href="https://corp.delaware.gov/howtoform/" target="_blank" rel="noreferrer">
                Division of Corporations
              </a>
              .
            </li>
            <li>
              Document authorized shares, classes, par value and voting and economic rights in the{' '}
              <a href="https://delcode.delaware.gov/title8/c001/sc01/index.html#102" target="_blank" rel="noreferrer">
                certificate
              </a>
              .
            </li>
            <li>
              Record{' '}
              <a href="https://delcode.delaware.gov/title8/c001/sc04/index.html#141" target="_blank" rel="noreferrer">
                directors
              </a>
              , bylaws, approvals and the stock ledger separately. xln signer weights govern this wallet only.
            </li>
          </ul>
        </details>
      )}
    </div>
  );
}
