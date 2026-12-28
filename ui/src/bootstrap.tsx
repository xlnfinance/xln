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

// Keep direct imports in cascade order. The button tests read this same list.
import './styles/app.css';
import './styles/app/balances-and-orderbook.css';
import './styles/app/rows-and-cards.css';
import './styles/app/controls.css';
import './styles/app/sheets.css';
import './styles/app/receipts.css';
import './styles/app/settings.css';
import './styles/app/gate.css';
import './styles/app/viewport.css';
import './styles/app/payment-routes.css';
import './styles/app/desk.css';
import './styles/app/appearance.css';
import './styles/app/overview.css';
import './styles/app/j-batch.css';

import './styles/wallet.css';
import './styles/wallet/balances.css';
import './styles/wallet/movements.css';
import './styles/wallet/sidebar.css';
import './styles/wallet/access.css';
import './styles/wallet/controls.css';
import './styles/wallet/overrides.css';
import './styles/wallet/receive.css';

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
