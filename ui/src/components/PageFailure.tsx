import { Component, type ReactNode } from 'react';

/** Without this boundary one screen that cannot load or draw leaves an empty page. The wallet keeps running outside React. */
export class PageFailure extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="page-failure" role="alert" data-testid="page-failure">
        <h1>This page could not open</h1>
        <p>Your wallet is still in this browser. Reload the page to continue.</p>
        <button type="button" className="gate-primary" onClick={() => window.location.reload()}>Reload wallet</button>
      </main>
    );
  }
}
