import * as readline from 'node:readline';
import type { CliSession } from '../lib/session';
import { formatAccountsPanel } from '../lib/accounts';
import { headerLine, shortId } from '../lib/presentation/format';
import { paint } from '../lib/presentation/theme';
import { saveSettings, type BarStyle } from '../lib/settings';
import { listDiscoverableHubs, formatHubList } from '../lib/actions/open-account';
import { parseDisputeOp } from '../lib/actions/dispute';
import { parseMoveKind } from '../lib/actions/move';
import { parseLendingOp } from '../lib/actions/lending';
import { runOperation } from '../lib/actions/operations';

type Tab =
  | 'accounts'
  | 'open'
  | 'pay'
  | 'receive'
  | 'swap'
  | 'move'
  | 'lending'
  | 'history'
  | 'manage';

const TABS: Tab[] = ['accounts', 'open', 'pay', 'receive', 'swap', 'move', 'lending', 'history', 'manage'];

const clear = (): void => {
  process.stdout.write('\x1b[2J\x1b[H');
};

const renderChrome = (session: CliSession, tab: Tab, status: string): void => {
  clear();
  console.log(paint('bold', 'xln wallet'));
  console.log(
    paint(
      'muted',
      `${shortId(session.entityId, 10, 6)} · ${session.jurisdictionName} · ${session.settings.apiBase} · bars=${session.settings.barStyle}`,
    ),
  );
  console.log(
    TABS.map(t => (t === tab ? paint('inverse', ` ${t} `) : paint('muted', ` ${t} `))).join(''),
  );
  console.log(headerLine(tab));
  if (status) console.log(paint('warn', status));
  console.log('');
};

const question = (rl: readline.Interface, prompt: string): Promise<string> =>
  new Promise(resolve => {
    rl.question(prompt, answer => resolve(String(answer || '').trim()));
  });

export const runTui = async (session: CliSession): Promise<void> => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let tab: Tab = 'accounts';
  let status = '';

  const refreshAccounts = (): void => {
    console.log(formatAccountsPanel(session));
    console.log('');
    console.log(paint('muted', 'keys: 1-9 tabs · r refresh · q quit'));
  };

  try {
    while (true) {
      renderChrome(session, tab, status);
      status = '';

      if (tab === 'accounts') {
        refreshAccounts();
        const key = await question(rl, '> ');
        if (key === 'q' || key === 'quit' || key === 'exit') break;
        if (key === 'r' || key === '') continue;
        const asNum = Number(key);
        if (Number.isInteger(asNum) && asNum >= 1 && asNum <= TABS.length) {
          tab = TABS[asNum - 1]!;
          continue;
        }
        if (TABS.includes(key as Tab)) {
          tab = key as Tab;
          continue;
        }
        status = `Unknown input: ${key}`;
        continue;
      }

      if (tab === 'open') {
        const hubs = await listDiscoverableHubs(session);
        console.log(formatHubList(hubs, session));
        console.log('');
        console.log(paint('muted', 'Enter hub # or entityId. Empty to go back. `id <entity>` for direct open.'));
        const answer = await question(rl, 'open> ');
        if (!answer) {
          tab = 'accounts';
          continue;
        }
        try {
          let hubId = answer;
          if (/^\d+$/.test(answer)) {
            const hub = hubs[Number(answer) - 1];
            if (!hub) throw new Error('Hub index out of range');
            hubId = hub.entityId;
          }
          if (answer.startsWith('id ')) hubId = answer.slice(3).trim();
          const creditText = (await question(rl, 'credit amount [100]: ')) || '100';
          const tokenRaw = (await question(rl, 'token id [1]: ')) || '1';
          const tokenId = Number(tokenRaw);
          status = (await runOperation(session, { op: 'open', hubEntityId: hubId, creditText, tokenId })).text;
          tab = 'accounts';
        } catch (err) {
          status = err instanceof Error ? err.message : String(err);
        }
        continue;
      }

      if (tab === 'pay') {
        console.log(formatAccountsPanel(session));
        const to = await question(rl, 'to entityId: ');
        if (!to) {
          tab = 'accounts';
          continue;
        }
        const amountText = await question(rl, 'amount: ');
        const tokenId = Number((await question(rl, 'token id [1]: ')) || '1');
        const mode = (await question(rl, 'mode direct|trusted|instant|async [instant]: ')) || undefined;
        const hub = await question(rl, 'hub (optional gateway): ');
        try {
          status = (await runOperation(session, { op: 'pay', to, amountText, tokenId, mode, hub: hub || undefined })).text;
          tab = 'accounts';
        } catch (err) {
          status = err instanceof Error ? err.message : String(err);
        }
        continue;
      }

      if (tab === 'receive') {
        console.log((await runOperation(session, { op: 'receive' })).text);
        await question(rl, '[enter] back ');
        tab = 'accounts';
        continue;
      }

      if (tab === 'swap') {
        console.log(formatAccountsPanel(session));
        console.log((await runOperation(session, { op: 'orders' })).text);
        const hub = await question(rl, 'hub entityId, or cancel <orderId>: ');
        if (hub.startsWith('cancel ')) {
          try {
            status = (await runOperation(session, { op: 'cancel-order', offerId: hub.slice(7).trim() })).text;
          } catch (err) {
            status = err instanceof Error ? err.message : String(err);
          }
          continue;
        }
        if (!hub) {
          tab = 'accounts';
          continue;
        }
        const giveTokenId = Number(await question(rl, 'give tokenId: '));
        const wantTokenId = Number(await question(rl, 'want tokenId: '));
        const giveAmountText = await question(rl, 'give amount: ');
        const wantAmountText = await question(rl, 'want amount: ');
        try {
          status = (await runOperation(session, {
            op: 'swap', hubEntityId: hub, giveTokenId, wantTokenId, giveAmountText, wantAmountText,
          })).text;
          tab = 'accounts';
        } catch (err) {
          status = err instanceof Error ? err.message : String(err);
        }
        continue;
      }

      if (tab === 'move') {
        console.log((await runOperation(session, { op: 'batch', batchOp: 'show' })).text);
        const kind = await question(rl, 'kind r2c|r2r|r2e, or sign|clear the batch: ');
        if (!kind) {
          tab = 'accounts';
          continue;
        }
        if (kind === 'sign' || kind === 'clear') {
          try {
            status = (await runOperation(session, { op: 'batch', batchOp: kind })).text;
          } catch (err) {
            status = err instanceof Error ? err.message : String(err);
          }
          continue;
        }
        const amountText = await question(rl, 'amount: ');
        const tokenId = Number((await question(rl, 'token id [1]: ')) || '1');
        const counterpartyId = kind === 'r2c' ? await question(rl, 'counterparty: ') : undefined;
        const to = kind !== 'r2c' ? await question(rl, 'to: ') : undefined;
        try {
          status = (await runOperation(session, { op: 'move', kind: parseMoveKind(kind), amountText, tokenId, counterpartyId, to })).text;
          tab = 'accounts';
        } catch (err) {
          status = err instanceof Error ? err.message : String(err);
        }
        continue;
      }

      if (tab === 'lending') {
        const op = await question(rl, 'op offer|borrow|repay|close|state: ');
        if (!op) {
          tab = 'accounts';
          continue;
        }
        const hub = await question(rl, 'hub entityId: ');
        const tokenId = Number((await question(rl, 'token id [1]: ')) || '1');
        try {
          if (op === 'state') {
            console.log((await runOperation(session, { op: 'lend-state', hubEntityId: hub, tokenId })).text);
            await question(rl, '[enter] ');
          } else {
            const lendOp = parseLendingOp(op);
            if (lendOp === 'close') {
              const savingsId = await question(rl, 'savings id [the only one]: ');
              const confirmed = (await question(rl, 'close even if it costs the interest? yes|[no]: ')) === 'yes';
              status = (await runOperation(session, { op: 'lend', lendOp, hubEntityId: hub, tokenId, savingsId, confirmed })).text;
              tab = 'accounts';
              continue;
            }
            const amountText = await question(rl, lendOp === 'repay' ? 'amount [all that is due]: ' : 'amount: ');
            const term = lendOp === 'repay' ? undefined : await question(rl, 'term demand|1h|1d|1m: ');
            const rate = lendOp === 'repay' ? undefined : await question(rl, 'rate in percent [show the offers]: ');
            const loanId = lendOp === 'repay' ? await question(rl, 'loan id [the only one]: ') : undefined;
            status = (await runOperation(session, {
              op: 'lend', lendOp, hubEntityId: hub, tokenId, amountText, term, rate, loanId,
            })).text;
            tab = 'accounts';
          }
        } catch (err) {
          status = err instanceof Error ? err.message : String(err);
        }
        continue;
      }

      if (tab === 'history') {
        console.log((await runOperation(session, { op: 'history' })).text);
        await question(rl, '[enter] back ');
        tab = 'accounts';
        continue;
      }

      if (tab === 'manage') {
        console.log(`barStyle: ${session.settings.barStyle} (closed|twin)`);
        console.log(`apiBase:  ${session.settings.apiBase}`);
        console.log(`dbPath:   ${session.settings.dbPath}`);
        console.log(`socket:   ${session.settings.socketPath}`);
        const next = await question(rl, 'set bars|api, or dispute show|start|finish <entityId>, or back: ');
        if (!next || next === 'back') {
          tab = 'accounts';
          continue;
        }
        if (next.startsWith('bars')) {
          const style = (next.split(/\s+/)[1] || (await question(rl, 'closed|twin: '))) as BarStyle;
          if (style !== 'closed' && style !== 'twin') {
            status = 'bars must be closed|twin';
            continue;
          }
          session.settings.barStyle = style;
          await saveSettings(session.settings);
          status = `bars=${style}`;
          continue;
        }
        if (next.startsWith('api')) {
          const url = next.split(/\s+/)[1] || (await question(rl, 'api base url: '));
          session.settings.apiBase = url.replace(/\/$/, '');
          await saveSettings(session.settings);
          status = `api=${session.settings.apiBase}`;
          continue;
        }
        if (next.startsWith('dispute')) {
          const [, disputeOp = '', counterpartyId = ''] = next.split(/\s+/);
          try {
            const op = parseDisputeOp(disputeOp);
            console.log((await runOperation(session, { op: 'dispute', disputeOp: op, counterpartyId })).text);
            const go = op === 'start' && (await question(rl, 'freeze this Account for good? yes|[no]: ')) === 'yes';
            if (go) console.log((await runOperation(session, { op: 'dispute', disputeOp: op, counterpartyId, confirmed: true })).text);
            await question(rl, '[enter] ');
          } catch (err) {
            status = err instanceof Error ? err.message : String(err);
          }
          continue;
        }
        status = `Unknown manage command: ${next}`;
      }
    }
  } finally {
    rl.close();
  }
};
