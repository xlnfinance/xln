import { useEffect, useState } from 'react';
import {
  getExtension, isNewer, ownRelease, siteRelease, type WalletRelease, type XlnExtension,
} from '../../runtime/extension';
import { CopyId } from '../CopyId';
import { Part } from './Part';

type Copy = { own: WalletRelease; checksum: string; fromStore: boolean };

const day = (release: WalletRelease): string => new Date(release.committedAt).toISOString().slice(0, 10);

/** What a careful person compares with an own build, and what this copy can and cannot do. */
export function ExtensionSettings() {
  const extension = getExtension();
  return extension && <ExtensionPart extension={extension} />;
}

function ExtensionPart({ extension }: { extension: XlnExtension }) {
  const [copy, setCopy] = useState<Copy | null>(null);
  const [site, setSite] = useState<WalletRelease | 'silent' | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    void Promise.all([ownRelease(), extension.checksum(), extension.fromStore()])
      .then(([own, checksum, fromStore]) => setCopy({ own, checksum, fromStore }))
      .catch(failure => setError(failure instanceof Error ? failure.message : String(failure)));
    void siteRelease().then(setSite, () => setSite('silent'));
  }, [extension]);
  return (
    <Part title="Extension" note="Build it from the sources and compare: the same commit gives the same checksum.">
      {error && <p className="issue" role="alert">{error}</p>}
      {copy && (
        <>
          <div className="setting">
            <div className="t">Version</div>
            <span className="muted" data-testid="extension-version">{copy.own.version} · {day(copy.own)}</span>
          </div>
          <div className="setting stacked">
            <div className="t">Commit</div>
            <CopyId value={copy.own.commit} label="Commit" full />
          </div>
          <div className="setting stacked">
            <div className="t">Checksum</div>
            <CopyId value={copy.checksum} label="Checksum" full />
          </div>
          <div className="setting stacked" data-testid="extension-mode">
            <div className="t">{copy.fromStore ? 'From the Chrome Web Store' : 'Developer mode'}</div>
            <div className="s">
              {copy.fromStore
                ? 'Chrome updates this copy by itself.'
                : 'You loaded this copy from a folder. It never updates by itself.'}
            </div>
            {!copy.fromStore && <UpdateLine own={copy.own} site={site} />}
          </div>
        </>
      )}
      <div className="setting stacked">
        <div className="t">Receiving with the wallet closed</div>
        <div className="s" data-testid="extension-background">
          Payments arrive while Chrome is running, also with this wallet closed. When Chrome is closed, nothing arrives.
          A wallet that asks for a password receives only after you unlock it once in each start of Chrome.
        </div>
      </div>
      {extension.panel && (
        <button type="button" className="btn ghost sm" onClick={() => void extension.openTab()} data-testid="extension-open-tab">
          Open in a full tab
        </button>
      )}
    </Part>
  );
}

function UpdateLine({ own, site }: { own: WalletRelease; site: WalletRelease | 'silent' | null }) {
  if (!site) return null;
  if (site === 'silent') return <div className="s" data-testid="extension-update">The site does not say which version is the newest.</div>;
  if (!isNewer(site, own)) return <div className="s" data-testid="extension-update">No newer version on the site.</div>;
  return (
    <p className="note" role="status" data-testid="extension-update">
      A newer version exists: {site.version} of {day(site)}, commit {site.commit.slice(0, 9)}. Build or unzip it into the
      same folder, then press the round arrow at xln in chrome://extensions. Do not press Remove: it deletes this wallet.
    </p>
  );
}
