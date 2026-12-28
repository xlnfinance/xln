import { paint } from './theme';

export const shortId = (id: string, head = 6, tail = 4): string => {
  const value = String(id || '');
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
};

export const headerLine = (title: string, width = 72): string => {
  const label = ` ${title} `;
  const pad = Math.max(0, width - label.length);
  const left = Math.floor(pad / 2);
  const right = pad - left;
  return paint('accent', `${'─'.repeat(left)}${label}${'─'.repeat(right)}`);
};

export const helpText = (): string =>
  [
    'xln — terminal wallet (in-process runtime)',
    '',
    'Usage:',
    '  xln                     interactive wallet TUI',
    '  xln status              show entity + accounts',
    '  xln hubs                list discovered hubs',
    '  xln open <hubEntityId> [--credit <amt>] [--token <id>]',
    '  xln pay <to> <amount> [--token <id>] [--mode instant|async|trusted|direct] [--hub <id>]   default instant',
    '  xln receive             print receive invoice / entity id',
    '  xln swap --give <id> --want <id> --amount <give> --want-amount <want> --hub <id>',
    '  xln orders              your open orders',
    '  xln cancel <orderId>    ask the hub to withdraw an order',
    '  xln move r2c --counterparty <id> | r2r --to <entityId> | r2e --to <address>  --amount <amt> [--token <id>]',
    '  xln batch [show|sign|clear]   moves and disputes that wait for your signature; sign sends them to the network',
    '  xln lend offer|borrow --hub <id> --amount <amt> --term demand|1h|1d|1m --rate <percent> [--token <id>]',
    '  xln lend repay --hub <id> [--amount <amt>] [--loan <id>] [--token <id>]',
    '  xln lend close --hub <id> [--savings <id>] [--token <id>] [--yes]   take savings back',
    '  xln lend state --hub <id> [--token <id>]',
    '  xln dispute show|start|finish <entityId> [--yes]   leave an Account without the other side',
    '  xln history             recent entity activity',
    '  xln settings [--bars closed|twin] [--api <url>]',
    '  xln daemon              shared local socket daemon for agents',
    '  xln onboard             create/import wallet',
    '  xln help',
    '',
    'Env:',
    '  XLN_API_BASE   API origin (default https://xln.finance)',
    '  XLN_HOME       config/db root (default ~/.xln)',
    '  XLN_DB_PATH    LevelDB root override',
    '  XLN_CLI_SOCKET unix socket for daemon',
    '  XLN_PASSPHRASE wallet unlock (non-interactive)',
  ].join('\n');
