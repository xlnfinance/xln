import { Component, type ReactNode } from 'react';
import { setDamagedVaultsAside, useApp } from '../runtime/store';

/** Without this boundary one screen that cannot load or draw leaves an empty page. The wallet keeps running outside React. */
export class PageFailure extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    if (useApp.getState().vaultsDamaged) return (
      <main className="page-failure" role="alert" data-testid="page-failure">
        <h1>Your list of saved wallets is damaged</h1>
        <p>
          The wallets and their money are still in this browser. Continue with an empty list, then enter your name and
          passphrase, or your recovery phrase: the wallet opens with its balance. The damaged list is kept aside.
        </p>
        <button type="button" className="gate-primary" onClick={() => {
          setDamagedVaultsAside();
          window.location.reload();
        }}>Continue with an empty list</button>
      </main>
    );
    return (
      <main className="page-failure" role="alert" data-testid="page-failure">
        <h1>This page could not open</h1>
        <p>What you saved in this browser is still here. Reload the page to continue.</p>
        <button type="button" className="gate-primary" onClick={() => window.location.reload()}>Reload wallet</button>
      </main>
    );
  }
}
