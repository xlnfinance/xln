import { formatDelaySeconds, type CorporatePassport } from '../../runtime/financial/ownership-activation';

type Terms = Pick<CorporatePassport, 'controlDelay' | 'dividendDelay' | 'foundationDelay'>;

// EntityRegistry._defaultArticles applies to batch registration. Existing entities always use the live passport.
const defaults: Terms = { controlDelay: 86400n, dividendDelay: 259200n, foundationDelay: 864000n };

export function Charter({ terms = defaults }: { terms?: Terms }) {
  return (
    <div className="formation-charter" data-testid="entity-charter">
      <h3 className="caps">{terms === defaults ? 'Initial charter' : 'Current charter'}</h3>
      <p className="note">Who can replace the board, and how long each proposal waits before activation.</p>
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
        CONTROL shares govern the board. DIVIDEND shares carry economic rights. Both start in the entity treasury. Board
        votes and share ownership are separate.
      </p>
      {terms.foundationDelay > 0n && (
        <p className="note">
          The Foundation can propose a replacement board after registration. Its waiting period is shown above.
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
              , bylaws, approvals and the stock ledger separately. XLN signer weights govern this wallet only.
            </li>
          </ul>
        </details>
      )}
    </div>
  );
}
