import { mountWallet } from '../src/bootstrap';
import { LedgerDashboard, LedgerEntrance, LedgerLayout } from './Ledger';
import './ledger.css';

mountWallet('ledger', { Dashboard: LedgerDashboard, Layout: LedgerLayout, Entrance: LedgerEntrance }, import.meta.env.MODE === 'ui2' ? import.meta.env.BASE_URL : '/ui2/');
