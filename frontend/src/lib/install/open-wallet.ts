/** Opens the web wallet, from the front page and from Join xln. */
export async function openWallet(): Promise<void> {
  // Loaded with the click: its chunk carries wallet code that these pages do not need.
  const { resolveWalletShellUrl, savePreferredWalletShell } = await import('#lib/wallet-shells/registry.ts');
  localStorage.setItem('open', 'true');
  savePreferredWalletShell('react');
  window.location.assign(resolveWalletShellUrl('react', window.location.origin));
}
