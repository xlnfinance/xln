import { expect, test } from 'bun:test';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { prepareDom } from '../testing/dom';
import { useApp } from '../runtime/store';
import { setTourActive, useTour } from '../tour/progress';
import { TUTORIALS } from '../tour/tutorials';
import type { Guidance } from '../tour/step';
import { Picker } from './Picker';
import { Bubble, Choice, Finished } from './Tour';

prepareDom();

/** Everything that the tutorial may take from the wallet. All of it reads. A new name here needs the question: can it act? */
const READS = new Set([
  'accountSafety', 'formatDuration', 'formatUsd', 'getTokenMeta', 'hasBackupFile', 'towerWithState', 'signedLendingPositions', 'readRecovery',
  'useApp', 'useWallet', 'walletCanCloseSafely', 'walletMoney', 'workLabel', 'WORK_PRESETS', 'ENTITY_SHARE_SUPPLY', 'isNumbered', 'openAccountsOf', 'isRecord', 'getAdapter',
]);
const root = new URL('..', import.meta.url).pathname;
const sources = async (): Promise<[string, string][]> => {
  const files = [...new Bun.Glob('tour/*.ts').scanSync(root)].filter(file => !file.includes('.test.'));
  return Promise.all([...files, 'components/Tour.tsx'].map(async file => [file, await Bun.file(root + file).text()]));
};

test('the tutorial takes only readers from the wallet and has no way to press, fill in, focus or navigate', async () => {
  const files = await sources();
  expect(files.length).toBeGreaterThan(8);
  for (const [file, code] of files) {
    for (const [, names, from] of code.matchAll(/^import \{([^}]*)\} from '([^']+)'/gm)) {
      if (!/runtime\/|@xln\//.test(from!)) continue;
      for (const name of names!.split(',').map(entry => entry.trim()).filter(entry => entry && !entry.startsWith('type '))) expect(READS, `${file} takes ${name}`).toContain(name);
    }
    expect(code, file).not.toMatch(/\.click\(|\.focus\(|\.submit\(|requestSubmit|dispatchEvent|\.value = |setRangeText|execCommand|clipboard|useNavigate|<Link|<Navigate|location\.(?:href|assign|replace|hash)|history\.|useApp\.setState|useApp\(s => s\.(?:set|toast)|\.(?:send|sendInput|enqueue)\(/);
  }
  const events = files.find(([file]) => file === 'tour/use-events.ts')![1];
  expect(events).toContain("Pick<RuntimeAdapter, 'read'>");
  expect(events.match(/adapter\.\w+/g)).toEqual(['adapter.read']);
});

type Press = { id: string; press: () => void };
/** Every button in what a component without own state draws. A list counts as one button for each of its rows. */
function buttons(node: ReactNode): Press[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement(node)) return [];
  const { type, props } = node as ReactElement<Record<string, unknown>>;
  if (type === Picker) {
    const { choices, onChange, foot } = props as { choices: { id: string }[]; onChange(id: string): void; foot(close: () => void): ReactNode };
    return [...choices.map(({ id }) => ({ id: 'tour-steps', press: () => onChange(id) })), ...buttons(foot(() => {}))];
  }
  if (type === 'button') return [{ id: String(props['data-testid']), press: props['onClick'] as () => void }];
  if (typeof type === 'function' && /^(?:Head|StepPicker)$/.test(type.name)) return buttons((type as (props: unknown) => ReactNode)(props));
  return buttons(props['children'] as ReactNode);
}

const PAGES = ['tour-back', 'tour-later', 'tour-next', 'tour-other', 'tour-skip', 'tour-steps'];

test('no button of any step changes the wallet, the route or a field', () => {
  const before = useApp.getState();
  const page = globalThis.document;
  const fields: string[] = [];
  const field = { get value() { return 'typed by the person'; }, set value(text: string) { fields.push(text); } };
  const g = globalThis as Record<string, unknown>;
  const route = g['location'];
  const pushes: string[] = [];
  g['document'] = { ...page, querySelector: () => field, querySelectorAll: () => [field] };
  g['location'] = new Proxy({}, { get: () => '/pay', set: (_, name) => { pushes.push(String(name)); return true; } });
  try {
    useApp.setState({ activeVaultId: 'reader' });
    const state = useApp.getState();
    const snapshot = { ...state };
    const seen = new Set<string>();
    for (const tutorial of TUTORIALS) for (const step of tutorial.steps) for (const waiting of [undefined, 'Waiting']) {
      const guidance: Guidance = { target: 'pay-submit', text: 'Words', ...(waiting ? { waiting } : {}) };
      const place = { step: step.id, done: [], result: '' };
      const drawn = buttons(Bubble({ tutorial, step, place, guidance, more: 'More', error: '' }));
      expect(drawn.length).toBeGreaterThan(tutorial.steps.length);
      for (const { id, press } of [...drawn, ...buttons(Finished({ tutorial, place }).props.children)]) { seen.add(id); press(); }
    }
    expect([...seen].filter(id => id !== 'tour-close').sort()).toEqual(PAGES);
    for (const { press } of buttons(Choice({ places: {} }).props.children)) press();
    expect(useTour.getState().wallets['reader']?.active).toBe(true);
    setTourActive(false);
    // The same store object: nothing of the wallet was written, not even with an equal value.
    expect(useApp.getState()).toBe(state);
    expect({ ...useApp.getState() }).toEqual(snapshot);
    expect(fields).toEqual([]);
    expect(pushes).toEqual([]);
  } finally {
    useApp.setState({ activeVaultId: before.activeVaultId });
    g['document'] = page;
    if (route === undefined) delete g['location']; else g['location'] = route;
  }
});

test('where money moves, the words send the person to the button of the wallet', async () => {
  const code = (await sources()).map(([, text]) => text).join('\n');
  expect(code).not.toMatch(/Press here|You will send/);
  const acts = ['pay-submit', 'swap-submit', 'collateral-confirm', 'dispute-open', 'dispute-prepare-confirm', 'batch-broadcast', 'loan-confirm', 'withdraw-confirm', 'move-draft', 'vault-forget-confirm'];
  for (const act of acts) {
    const words = [...code.matchAll(new RegExp(`['> ]${act}[\`'](?:,| \\}).*?text: ([\`'].*?[\`'])[ ,]`, 'g'))].map(([, text]) => text!);
    expect(words.length, act).toBeGreaterThan(0);
    for (const text of words) expect(text, act).toContain('yourself');
  }
});
