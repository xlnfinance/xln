import { RuntimeCommandGate } from './components/RuntimeCommandGate';
import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Shell, type WalletLayoutProps } from './components/Shell';
import { Toasts } from './components/Toasts';
import { PaymentReceiptSheet } from './components/PaymentReceipt';
import { useApp } from './runtime/store';
import { startPaymentTerminal } from './runtime/financial/receipts';
import { Gate } from './screens/Gate';

const Home = lazy(() => import('./screens/Home').then(m => ({ default: m.Home })));
const AccountDetail = lazy(() => import('./screens/AccountDetail').then(m => ({ default: m.AccountDetail })));
const Pay = lazy(() => import('./screens/Pay').then(m => ({ default: m.Pay })));
const Swap = lazy(() => import('./screens/Swap').then(m => ({ default: m.Swap })));
const Receive = lazy(() => import('./screens/Receive').then(m => ({ default: m.Receive })));
const Move = lazy(() => import('./screens/Move').then(m => ({ default: m.Move })));
const ActivityScreen = lazy(() => import('./screens/Activity').then(m => ({ default: m.ActivityScreen })));
const SettingsScreen = lazy(() => import('./screens/Settings').then(m => ({ default: m.SettingsScreen })));
const Manage = lazy(() => import('./screens/Manage').then(m => ({ default: m.Manage })));
const ClauseLab = lazy(() => import('./screens/ClauseLab').then(m => ({ default: m.ClauseLab })));
const Assets = lazy(() => import('./screens/Assets').then(m => ({ default: m.Assets })));
const Lending = lazy(() => import('./screens/Lending').then(m => ({ default: m.Lending })));
const Ownership = lazy(() => import('./screens/Ownership').then(m => ({ default: m.Ownership })));
const Sovereignty = lazy(() => import('./screens/Sovereignty').then(m => ({ default: m.Sovereignty })));
const Desk = lazy(() => import('./screens/Desk').then(m => ({ default: m.Desk })));

/** `/#pay/<invoice>` is the canonical wallet link; it opens Pay with the invoice applied. */
function useInvoiceDeepLink(): void {
  const navigate = useNavigate();
  const { hash } = useLocation();
  useEffect(() => {
    const raw = hash.startsWith('#') ? hash.slice(1) : hash;
    if (!raw.toLowerCase().startsWith('pay/')) return;
    // Build the link from the hash this render saw, not the live address: a repeated effect
    // (StrictMode, or a remount behind the Gate) runs after the first one already moved to /pay.
    navigate('/pay', { replace: true, state: { invoice: new URL(`#${raw}`, window.location.href).href } });
  }, [hash, navigate]);
}

/** Desk replaces Home on wide viewports when the user chose the dense layout. */
function HomeOrDesk() {
  const density = useApp(s => s.density);
  const [wide, setWide] = useState(() => window.innerWidth >= 1024);
  useEffect(() => {
    const onResize = (): void => setWide(window.innerWidth >= 1024);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return density === 'desk' && wide ? <Desk /> : <Home />;
}

export type WalletPresentation = {
  Dashboard: ComponentType;
  Layout: ComponentType<WalletLayoutProps>;
  Entrance: ComponentType<{ children: ReactNode }>;
};

export default function App({ presentation }: { presentation?: WalletPresentation } = {}) {
  return (
    <>
      <RuntimeCommandGate />
      <WalletApp presentation={presentation} />
    </>
  );
}

function WalletApp({ presentation }: { presentation: WalletPresentation | undefined }) {
  const status = useApp(s => s.adapterStatus);
  const booting = useApp(s => s.booting);
  const activeEntityId = useApp(s => s.activeEntityId);
  // The wallet needs a connected runtime and a chosen entity; anything less stays on the gate.
  const connected = status === 'connected' && !booting && Boolean(activeEntityId);

  useInvoiceDeepLink();

  useEffect(() => {
    if (!connected) return;
    return startPaymentTerminal();
  }, [connected]);

  const Dashboard = presentation?.Dashboard ?? HomeOrDesk;
  const Entrance = presentation?.Entrance;
  if (!connected) {
    return (
      <>
        {Entrance ? <Entrance><Gate /></Entrance> : <Gate />}
        <Toasts />
      </>
    );
  }

  return (
    <Shell layout={presentation?.Layout}>
      <Suspense>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/manage/clauses" element={<ClauseLab />} />
          <Route path="/accounts/:counterpartyId" element={<AccountDetail />} />
          <Route path="/pay" element={<Pay />} />
          <Route path="/swap" element={<Swap />} />
          <Route path="/receive" element={<Receive />} />
          <Route path="/move" element={<Move />} />
          <Route path="/sovereignty" element={<Sovereignty />} />
          <Route path="/desk" element={<Desk />} />
          <Route path="/manage" element={<Manage />} />
          <Route path="/assets" element={<Assets />} />
          <Route path="/lend" element={<Lending />} />
          <Route path="/ownership" element={<Ownership />} />
          <Route path="/activity" element={<ActivityScreen />} />
          <Route path="/settings" element={<SettingsScreen />} />
          <Route path="*" element={presentation ? <Dashboard /> : <Home />} />
        </Routes>
      </Suspense>
      <PaymentReceiptSheet />
    </Shell>
  );
}
