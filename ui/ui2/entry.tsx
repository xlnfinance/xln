import { mountWallet } from '../src/bootstrap';
import { LedgerDashboard, LedgerLayout } from './Ledger';

mountWallet('ledger', { Dashboard: LedgerDashboard, Layout: LedgerLayout }, import.meta.env.MODE === 'ui2' ? import.meta.env.BASE_URL : '/ui2/');
