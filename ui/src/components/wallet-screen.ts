/** Recovery stays available during an entity switch. Lending can use token IDs without a catalog. */
export function walletScreen(path: string, boardReady: boolean, pendingBoard: boolean, assetsReady: boolean) {
  if (path === '/settings' || path === '/sovereignty') return 'ready';
  if (!boardReady) return 'loading';
  if (pendingBoard) return path === '/ownership' || path === '/activity' ? 'ready' : 'quorum';
  return assetsReady || path === '/lend' ? 'ready' : 'loading';
}
