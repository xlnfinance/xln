import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { installBrowserErrorTelemetry } from '@xln/frontend/lib/debug/browser-telemetry';
import { getAdapter } from './runtime/adapter';
import { preloadXLN } from './runtime/xln-loader';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/wallet.css';
import './styles/home.css';
import './styles/fintech.css';

document.documentElement.dataset['walletShell'] = 'react';

installBrowserErrorTelemetry(() => {
  const adapter = getAdapter();
  return adapter?.mode === 'remote' && adapter.authLevel === 'admin';
});

preloadXLN();

const root = document.getElementById('root');
if (!root) throw new Error('UI_ROOT_MISSING');

createRoot(root).render(
  <StrictMode>
    <BrowserRouter basename={import.meta.env.BASE_URL}>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
