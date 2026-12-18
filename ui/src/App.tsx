import { XlnLogin } from './components/XlnLogin';
import { RuntimeCommandGate } from './components/RuntimeCommandGate';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Shell, type WalletLayoutProps } from './components/Shell';
import { Toasts } from './components/Toasts';
import { PaymentReceiptSheet } from './components/PaymentReceipt';
import { useApp } from './runtime/store';
import { startPaymentTerminal } from './runtime/financial/receipts';
import { Gate } from './screens/Gate';
import { invoiceLinkAfterGate } from './screens/invoice-checkout';

const Home = lazy(() => import('./screens/Home').then(m => ({ default: m.Home })));
const AccountDetail = lazy(() => import('./screens/AccountDetail').then(m => ({ default: m.AccountDetail })));
const Pay = lazy(() => import('./screens/Pay').then(m => ({ default: m.Pay })));
const Swap = lazy(() => import('./screens/Swap').then(m => ({ default: m.Swap })));
const Receive = lazy(() => import('./screens/Receive').then(m => ({ default: m.Receive })));
const Move = lazy(() => import('./screens/Move').then(m => ({ default: m.Move })));
const ActivityScreen = lazy(() => import('./screens/Activity').then(m => ({ default: m.ActivityScreen })));
const SettingsScreen = lazy(() => import('./screens/Settings').then(m => ({ default: m.SettingsScreen })));
const Manage = lazy(() => import('./screens/Manage').then(m => ({ default: m.Manage })));
const Inspector = lazy(() => import('./screens/Inspector').then(m => ({ default: m.Inspector })));
const ClauseLab = lazy(() => import('./screens/ClauseLab').then(m => ({ default: m.ClauseLab })));
const Assets = lazy(() => import('./screens/Assets').then(m => ({ default: m.Assets })));
const Lending = lazy(() => import('./screens/Lending').then(m => ({ default: m.Lending })));
const Ownership = lazy(() => import('./screens/Ownership').then(m => ({ default: m.Ownership })));
const Sovereignty = lazy(() => import('./screens/Sovereignty').then(m => ({ default: m.Sovereignty })));
const Desk = lazy(() => import('./screens/Desk').then(m => ({ default: m.Desk })));

/** `/#pay/<invoice>` is the canonical wallet link; it opens Pay with the invoice applied. */
function useInvoiceDeepLink(connected: boolean): void {
  const navigate = useNavigate();
  const { hash } = useLocation();
  const pending = useRef<string | null>(null);
  useEffect(() => {
    const invoice = invoiceLinkAfterGate(hash, window.location.href, pending.current);
    pending.current = connected ? null : invoice;
    if (connected && invoice) navigate('/pay', { replace: true, state: { invoice } });
  }, [connected, hash, navigate]);
}

/** An open page belongs to the wallet that opened it; another wallet starts at its own Home. Links in the hash still apply. */
function useHomeOnWalletChange(connected: boolean): void {
  const navigate = useNavigate();
  const { hash } = useLocation();
  const vaultId = useApp(s => s.activeVaultId);
  const opened = useRef(vaultId);
  useLayoutEffect(() => {
    if (!connected || !vaultId || opened.current === vaultId) return;
    const switched = opened.current !== null;
    opened.current = vaultId;
    if (switched) navigate({ pathname: '/', hash }, { replace: true });
  }, [connected, vaultId, hash, navigate]);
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
      <BridgeConsent />
      <WalletApp presentation={presentation} />
    </>
  );
}

const useWalletConnected = () =>
  useApp(s => s.adapterStatus === 'connected' && !s.booting && Boolean(s.activeEntityId));

function BridgeConsent() {
  const connected = useWalletConnected();
  const location = useLocation();
  const navigate = useNavigate();
  const loginRequest = location.hash;
  if (!connected || !loginRequest.startsWith('#xln-login?')) return null;
  const closeLogin = () => {
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: location.state });
  };
  return <XlnLogin key={loginRequest} hash={loginRequest} onClose={closeLogin} />;
}

function WalletApp({ presentation }: { presentation: WalletPresentation | undefined }) {
  const connected = useWalletConnected();
  useHomeOnWalletChange(connected);
  useInvoiceDeepLink(connected);

  // The monitor pauses while disconnected and retains its delivered cursor.
  useEffect(startPaymentTerminal, []);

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
          <Route path="/inspector" element={<Inspector />} />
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
