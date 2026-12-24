import type { ReactNode } from 'react';

export function WalletScale({ children }: { children: ReactNode }) {
  return <div className="screen wallet-home fade-in">{children}</div>;
}
