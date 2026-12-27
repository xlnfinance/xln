import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { PageFailure } from './components/PageFailure';
import { getExtension } from './runtime/extension';
import { initializeNativeShell } from './native/shell';
import { handOverOpenWallet, receiveWhileClosed } from './runtime/standby';
import { followStoredVaults } from './runtime/store';
import { installBrowserErrorTelemetry } from '@xln/frontend/lib/debug/browser-telemetry';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/wallet.css';
import './styles/home.css';
import './styles/fintech.css';
import './styles/tour.css';
import './styles/liquid-glass.css';
import '@xln/frontend/lib/wallet-shells/skin.css';
import './styles/ledger.css';
import './styles/parts.css';
import './styles/picker.css';
import './styles/form.css';

export function mountWallet(basename = import.meta.env.BASE_URL): void {
  document.documentElement.dataset['walletShell'] = 'react';

  installBrowserErrorTelemetry(() => {
    const protocol = window.location.protocol;
    return protocol === 'http:' || protocol === 'https:';
  });

  const root = document.getElementById('root');
  if (!root) throw new Error('UI_ROOT_MISSING');
  void initializeNativeShell();
  followStoredVaults();

  // Account proofs live only in this browser: ask it not to evict them, and keep the page that can
  // use them, so the owner can leave even when nobody serves this address any more. Defer registration
  // until after first load so it never competes with warmXLN() or Opening a wallet for bandwidth.
  if (import.meta.env.PROD && 'serviceWorker' in navigator && !getExtension()) {
    void navigator.storage.persist();
    const registerOfflineCopy = () => {
      navigator.serviceWorker
        .register(`${import.meta.env.BASE_URL}offline-worker.js`)
        .catch(error => console.error('[xln] this wallet has no offline copy', error));
    };
    const scheduleOfflineCopy = () => {
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(registerOfflineCopy, { timeout: 10_000 });
      } else {
        window.setTimeout(registerOfflineCopy, 8_000);
      }
    };
    if (document.readyState === 'complete') window.setTimeout(scheduleOfflineCopy, 8_000);
    else window.addEventListener('load', () => window.setTimeout(scheduleOfflineCopy, 8_000), { once: true });
  }

  const show = (): (() => void) => {
    const wallet = createRoot(root);
    wallet.render(
      <StrictMode>
        <BrowserRouter basename={basename}>
          <PageFailure>
            <App />
          </PageFailure>
        </BrowserRouter>
      </StrictMode>,
    );
    return () => wallet.unmount();
  };
  const extension = getExtension();
  if (extension?.hidden) return void receiveWhileClosed(extension, show);
  if (extension) handOverOpenWallet();
  show();
}

if ('xlnDesktop' in window) document.documentElement.dataset['desktop'] = 'true';
