import { XlnLogin } from './components/XlnLogin';
import { NetworkNotice } from './components/NetworkNotice';
import { RuntimeCommandGate } from './components/RuntimeCommandGate';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Shell } from './components/Shell';
import { ScreenLock } from './components/ScreenLock';
import { Toasts } from './components/Toasts';
import { PaymentReceiptSheet } from './components/PaymentReceipt';
import { ReplacingState } from './components/NewerState';
import { getDesktopBridge } from './runtime/desktop';
import { subscribeNativeDeepLinks, type ReactNativeDeepLink } from './native/shell';
import { stripLocalPairingLink } from './runtime/local-pairing';
import { useApp } from './runtime/store';
import { useInactivityLock } from './runtime/inactivity-lock';
import { useRecoverySync } from './runtime/recovery-sync';
import { startPaymentTerminal } from './runtime/financial/receipts';
import { CompactOverview, LedgerEntrance } from './Ledger';
import { Gate } from './screens/Gate';
import { Terms } from './screens/Terms';
import { EntranceTour } from './components/Tour';
import { invoiceLink } from './screens/invoice-checkout';
import { stripRemoteRuntimeLink } from '../../frontend/src/lib/utils/runtime/remoteRuntimeLink';
import { Loading } from './components/Loading';
import { RoutePerfTracker } from './runtime/perf-bench';

const Home = lazy(() => import('./screens/Home').then(m => ({ default: m.Home })));
const AccountDetail = lazy(() => import('./screens/AccountDetail').then(m => ({ default: m.AccountDetail })));
const Pay = lazy(() => import('./screens/Pay').then(m => ({ default: m.Pay })));
const Swap = lazy(() => import('./screens/Swap').then(m => ({ default: m.Swap })));
const Receive = lazy(() => import('./screens/Receive').then(m => ({ default: m.Receive })));
const Move = lazy(() => import('./screens/Move').then(m => ({ default: m.Move })));
const ActivityScreen = lazy(() => import('./screens/Activity').then(m => ({ default: m.ActivityScreen })));
const Jurisdictions = lazy(() => import('./screens/Jurisdictions').then(m => ({ default: m.Jurisdictions })));
const SettingsScreen = lazy(() => import('./screens/Settings').then(m => ({ default: m.SettingsScreen })));
const Batch = lazy(() => import('./screens/Batch').then(m => ({ default: m.Batch })));
const Manage = lazy(() => import('./screens/Manage').then(m => ({ default: m.Manage })));
const More = lazy(() => import('./screens/More').then(m => ({ default: m.More })));
const Inspector = lazy(() => import('./screens/Inspector').then(m => ({ default: m.Inspector })));
const NetworkView = lazy(() => import('./components/network-view/NetworkView').then(m => ({ default: m.NetworkView })));
const Graph3D = lazy(() => import('./screens/Graph3D').then(m => ({ default: m.Graph3D })));
const ClauseLab = lazy(() => import('./screens/ClauseLab').then(m => ({ default: m.ClauseLab })));
const Copilot = lazy(() => import('./screens/Copilot').then(m => ({ default: m.Copilot })));
const Assets = lazy(() => import('./screens/Assets').then(m => ({ default: m.Assets })));
const Lending = lazy(() => import('./screens/Lending').then(m => ({ default: m.Lending })));
const Ownership = lazy(() => import('./screens/Ownership').then(m => ({ default: m.Ownership })));
const Sovereignty = lazy(() => import('./screens/Sovereignty').then(m => ({ default: m.Sovereignty })));
const Desk = lazy(() => import('./screens/Desk').then(m => ({ default: m.Desk })));

/** Shared links open a review screen. While the wallet is locked the link waits in the address. */
function useWalletLinks(connected: boolean): void {
  const navigate = useNavigate();
  const { hash, pathname } = useLocation();
  useEffect(() => {
    if (!connected) return;
    const route = /^#invite\//i.test(hash) ? '/manage' : hash.startsWith('#network=') ? '/jurisdictions' : null;
    if (route) {
      if (pathname !== route) navigate({ pathname: route, hash }, { replace: true });
      return;
    }
    const invoice = invoiceLink(hash, window.location.href);
    if (invoice) navigate('/pay', { replace: true, state: { invoice } });
  }, [connected, hash, pathname, navigate]);
}

/**
 * Only the entrance reads a link to a node or to a list of nodes, and it reads the address once. Opened in a tab that
 * already shows a wallet, such a link changes nothing but the hash, so the page starts again.
 */
function useEntranceLinks(): void {
  useEffect(() => {
    const open = (): void => {
      const url = new URL(window.location.href);
      if (stripRemoteRuntimeLink(stripLocalPairingLink(url)).href !== url.href) window.location.reload();
    };
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, []);
}

/** Routes normalized native `xln://` deep links; gated routes wait until the wallet unlocks. */
function useNativeDeepLink(connected: boolean): void {
  const navigate = useNavigate();
  const [pendingRoute, setPendingRoute] = useState<ReactNativeDeepLink | null>(null);
  const hasOpenSession = useApp(s => Boolean(s.activeEntityId) && !s.booting);
  const connectedRef = useRef(connected);
  const hasOpenSessionRef = useRef(hasOpenSession);
  connectedRef.current = connected;
  hasOpenSessionRef.current = hasOpenSession;
  useEffect(() => subscribeNativeDeepLinks(target => {
    if (!target.requiresUnlocked) {
      if (
        target.isEntranceReload
        && (connectedRef.current || hasOpenSessionRef.current)
        && !window.confirm('Switch to a different node? Your open wallet will reload.')
      ) {
        return;
      }
      // Drop any earlier gated route so a stale unlock target never overwrites an accepted link.
      setPendingRoute(null);
      navigate({ pathname: target.pathname, search: target.search, hash: target.hash }, { replace: true });
      if (target.hash && !/^#(pay\/|xln-login\?)/i.test(target.hash)) {
        window.dispatchEvent(new Event('hashchange'));
      }
      return;
    }
    setPendingRoute(target);
  }), [navigate]);
  useEffect(() => {
    if (!connected || !pendingRoute) return;
    setPendingRoute(null);
    navigate({ pathname: pendingRoute.pathname, search: pendingRoute.search, hash: pendingRoute.hash }, { replace: true });
  }, [connected, pendingRoute, navigate]);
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
  if (density === 'compact') return <CompactOverview />;
  return density === 'desk' && wide ? <Desk /> : <Home />;
}

export default function App() {
  if (useApp(s => s.vaultsDamaged)) throw new Error('VAULT_REGISTRY_INVALID');
  const uiLocked = useApp(s => s.uiLocked);
  return (
    <>
      {!uiLocked && <RuntimeCommandGate />}
      <NetworkNotice />
      <BridgeConsent />
      <WalletApp />
    </>
  );
}

const useWalletConnected = () =>
  useApp(s => s.adapterStatus === 'connected' && !s.booting && Boolean(s.activeEntityId));

function BridgeConsent() {
  const connected = useWalletConnected();
  const uiLocked = useApp(s => s.uiLocked);
  const location = useLocation();
  const navigate = useNavigate();
  const loginRequest = location.hash;
  if (!connected || uiLocked || !/^#xln-login\?/i.test(loginRequest)) return null;
  const closeLogin = () => {
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: location.state });
  };
  return <XlnLogin key={loginRequest} hash={loginRequest} onClose={closeLogin} />;
}

/** Keep automatic backups and watchtower renewal running even while ScreenLock hides Shell. */
function RecoverySyncBridge() {
  useRecoverySync();
  return null;
}

function WalletApp() {
  const connected = useWalletConnected();
  const uiLocked = useApp(s => s.uiLocked);
  const unlocked = connected && !uiLocked;
  const replacing = useApp(s => s.replacing !== null);
  const visit = useApp(s => s.screenVisit);
  const location = useLocation();
  useInactivityLock(connected);
  useHomeOnWalletChange(connected);
  useEntranceLinks();
  useWalletLinks(unlocked);
  useNativeDeepLink(unlocked);

  // Tray actions are navigation only. A locked wallet must finish its normal login first.
  const navigate = useNavigate();
  const [action, setAction] = useState(() => getDesktopBridge() ? new URLSearchParams(window.location.search).get('action') : null);
  useEffect(() => getDesktopBridge()?.onWalletAction?.(setAction), []);
  useEffect(() => {
    if (!unlocked || !action) return;
    setAction(null);
    if (['pay', 'receive', 'swap'].includes(action)) navigate('/' + action, { replace: true });
  }, [action, unlocked, navigate]);

  // The monitor pauses while disconnected and retains its delivered cursor.
  useEffect(startPaymentTerminal, []);

  if (location.pathname === '/terms' && !replacing) {
    return (
      <>
        {connected && <RecoverySyncBridge />}
        <Terms />
        {!uiLocked && <Toasts />}
      </>
    );
  }

  // Recordings are public: they open without a wallet, and beside an open one.
  if (/^\/graph3d(\/|$)/.test(location.pathname) && !replacing && !uiLocked) {
    return (
      <>
        {connected && <RecoverySyncBridge />}
        <Suspense fallback={<Loading size="page" rows={6} label="Opening the table…" />}>{location.pathname === '/graph3d/drawn' ? <Graph3D /> : <NetworkView connected={connected} />}</Suspense>
        <Toasts />
      </>
    );
  }

  if (!connected || replacing) {
    return (
      <>
        {replacing ? <ReplacingState /> : <LedgerEntrance><Gate /><EntranceTour /></LedgerEntrance>}
        <Toasts />
      </>
    );
  }

  if (uiLocked) {
    return (
      <>
        <RecoverySyncBridge />
        <ScreenLock />
      </>
    );
  }

  return (
    <>
      <RecoverySyncBridge />
      <Shell>
      <RoutePerfTracker />
      <Suspense fallback={<div className="screen"><Loading size="page" rows={6} label="Opening the screen…" /></div>}>
        <Routes key={visit}>
          <Route path="/" element={<HomeOrDesk />} />
          <Route path="/manage/clauses" element={<ClauseLab />} />
          <Route path="/accounts/:counterpartyId" element={<AccountDetail />} />
          <Route path="/pay" element={<Pay />} />
          <Route path="/swap" element={<Swap />} />
          <Route path="/receive" element={<Receive />} />
          <Route path="/move" element={<Move />} />
          <Route path="/sovereignty" element={<Sovereignty />} />
          <Route path="/desk" element={<Desk />} />
          <Route path="/batch" element={<Batch />} />
          <Route path="/manage" element={<Manage />} />
          <Route path="/more" element={<More />} />
          <Route path="/inspector" element={<Inspector />} />
          <Route path="/copilot" element={<Copilot />} />
          <Route path="/assets" element={<Assets />} />
          <Route path="/lend" element={<Lending />} />
          <Route path="/ownership" element={<Ownership />} />
          <Route path="/activity" element={<ActivityScreen />} />
          <Route path="/jurisdictions" element={<Jurisdictions />} />
          <Route path="/settings" element={<SettingsScreen />} />
          <Route path="/terms" element={<Terms />} />
          <Route path="*" element={<HomeOrDesk />} />
        </Routes>
      </Suspense>
      <PaymentReceiptSheet />
    </Shell>
    </>
  );
}
