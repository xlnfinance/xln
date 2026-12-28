import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon, type IconName } from './Icons';
import { useModalDialog } from './Sheet';
import { useI18n } from '../i18n/useI18n';
import { useApp } from '../runtime/store';
import { manageHref, manageParts } from './account/manage-parts';
import { setTourActive } from '../tour/progress';
import { useServedEntities } from '../runtime/entities';
import { useSwitchEntity } from '../runtime/open-forms';
import { useWallet } from '../runtime/views';

type Command = { id: string; title: string; hint?: string; icon: IconName; run: () => void; keywords?: string; testId?: string };

/**
 * ⌘K. Every destination and every account, one keystroke away. Desktop only:
 * on a phone the tab bar is the palette. Stay inert while closed so hidden
 * chrome never subscribes to wallet frames or entity lists.
 */
export function Palette() {
	const [open, setOpen] = useState(false);

	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
				event.preventDefault();
				setOpen(value => !value);
			}
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, []);

	return open ? <OpenPalette onClose={() => setOpen(false)} /> : null;
}

function OpenPalette({ onClose }: { onClose: () => void }) {
	const { t } = useI18n();
	const jurisdictions = t('nav.jurisdictions');
	const networks = t('settings.networks');
	const switchTo = useSwitchEntity();
	const navigate = useNavigate();
	const entityId = useApp(s => s.activeEntityId);
	const theme = useApp(s => s.theme);
	const setTheme = useApp(s => s.setTheme);
	const density = useApp(s => s.density);
	const setDensity = useApp(s => s.setDensity);
	const wallet = useWallet(entityId);
	const entities = useServedEntities(true);
	const [query, setQuery] = useState('');
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const dialog = useModalDialog();
	const listId = useId();
	const selectedRow = useRef<HTMLButtonElement>(null);

	const commands = useMemo<Command[]>(() => {
		const go = (to: string) => () => navigate(to);
		const list: Command[] = [
			{ id: 'pay', title: 'Pay', hint: 'send money', icon: 'pay', run: go('/pay') },
			{ id: 'receive', title: 'Receive', hint: 'invoice, QR', icon: 'receive', run: go('/receive') },
			{ id: 'swap', title: 'Swap', hint: 'exchange currencies', icon: 'swap', run: go('/swap') },
			{ id: 'move', title: 'Move', hint: 'External on-chain ↔ Reserve ↔ Account', icon: 'arrow', run: go('/move') },
			{ id: 'inspector', title: 'Inspector', hint: 'network graph, database, replicas', icon: 'graph', run: go('/inspector'), keywords: 'pro db indexeddb wal leveldb debug' },
			{ id: 'graph3d', title: 'Graph 3D', hint: '3D topology and bank-run simulator', icon: 'graph', run: go('/graph3d'), keywords: '3d graph topology cascade simulation bank run' },
			{ id: 'copilot', title: 'AI Treasury Copilot', hint: '⌘J side chat · ⌘⇧J full page', icon: 'bolt', run: go('/copilot'), keywords: 'ai assistant chat copilot treasury guide' },
			{ id: 'home', title: 'Home', icon: 'home', run: go('/') },
			{ id: 'desk', title: 'Trading desk', hint: 'all accounts in one table', icon: 'desk', run: go('/desk') },
			{ id: 'activity', title: 'Activity', icon: 'activity', run: go('/activity') },
			{ id: 'manage', title: 'Accounts', hint: 'every account, what waits for you', icon: 'accounts', run: go('/manage'), keywords: 'manage credit limit collateral' },
			{ id: 'sovereignty', title: 'Security', hint: 'keys, backups, unsecured money', icon: 'shield', run: go('/sovereignty') },
			{ id: 'assets', title: 'Assets', hint: 'External on-chain balance, test money, debts', icon: 'wallet', run: go('/assets') },
			{ id: 'lend', title: 'Lending', icon: 'bank', run: go('/lend') },
			{ id: 'ownership', title: 'Companies', icon: 'shield', run: go('/ownership') },
			{ id: 'jurisdictions', title: jurisdictions, hint: networks, icon: 'link', run: go('/jurisdictions'), keywords: 'jurisdictions networks rpc gas sync' },
			{ id: 'settings', title: 'Settings', icon: 'settings', run: go('/settings') },
			{ id: 'appearance', title: 'Appearance', icon: 'settings', run: go('/settings#appearance'), keywords: 'layout compact ledger theme colors fonts skins' },
			{ id: 'tour', title: 'Tutorial', hint: 'learn by doing, with test money', icon: 'bolt', run: () => setTourActive(true), keywords: 'learn tutorial help' },
			{ id: 'theme', title: theme === 'dark' ? 'Light theme' : 'Dark theme', icon: theme === 'dark' ? 'sun' : 'moon', run: () => setTheme(theme === 'dark' ? 'light' : 'dark'), keywords: 'theme appearance' },
			{ id: 'density', title: density === 'desk' ? 'Overview layout' : 'Desk layout', icon: 'filter', run: () => setDensity(density === 'desk' ? 'comfort' : 'desk'), keywords: 'layout density' },
		];
		// Every entity this runtime serves, so a second one is reachable without leaving the keyboard.
		for (const entity of entities) {
			const active = entity.entityId === entityId;
			list.push({
				id: `entity-${entity.entityId}`,
				title: `Switch to ${entity.label}`,
				hint: [active ? 'active entity' : 'entity', entity.isHub ? 'hub' : '', entity.jurisdiction].filter(Boolean).join(' · '),
				icon: active ? 'check' : 'shield',
				run: () => {
					switchTo(entity.entityId);
				},
				keywords: `${entity.entityId} entity switch identity`,
				testId: 'palette-entity',
			});
		}
		for (const account of wallet.accounts) {
			list.push({
				id: `account-${account.counterpartyId}`,
				title: account.label,
				hint: account.isHub ? 'hub account' : 'account',
				icon: 'accounts',
				run: go(`/accounts/${account.counterpartyId}`),
				keywords: `${account.counterpartyId} manage`,
			});
			list.push({ id: `pay-${account.counterpartyId}`, title: `Pay ${account.label}`, icon: 'pay', run: go(`/pay?to=${account.counterpartyId}`), keywords: 'send' });
			for (const part of account.dispute === 'none' ? manageParts(account) : []) {
				list.push({
					id: `${part.id}-${account.counterpartyId}`, title: part.title, hint: 'manage', icon: part.id === 'dispute' ? 'shield' : 'settings',
					run: go(manageHref(account.counterpartyId, part.id)), keywords: part.words,
				});
			}
		}
		return list;
	}, [navigate, jurisdictions, networks, theme, setTheme, density, setDensity, wallet.accounts, entities, entityId]);

	const matches = useMemo(() => {
		const needle = query.trim().toLowerCase();
		if (!needle) return commands.slice(0, 32);
		return commands.filter(command => `${command.title} ${command.hint ?? ''} ${command.keywords ?? ''}`.toLowerCase().includes(needle)).slice(0, 32);
	}, [commands, query]);

	const cursor = Math.max(0, matches.findIndex(command => command.id === selectedId));
	const active = matches[cursor];
	useLayoutEffect(() => {
		selectedRow.current?.scrollIntoView({ block: 'nearest' });
	}, [active?.id, cursor, query]);

	const pick = (command: Command): void => {
		onClose();
		command.run();
	};

	return (
		<dialog ref={dialog} className="palette" aria-label="Command palette" data-testid="palette"
			onCancel={event => { event.preventDefault(); onClose(); }}
			onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
				<div className="palette-input">
					<Icon name="search" size={16} />
					<input
						role="combobox"
						aria-label="Command palette"
						aria-expanded="true"
						aria-controls={listId}
						aria-activedescendant={active ? `${listId}-${active.id}` : undefined}
						className="input"
						placeholder="Jump to… (⌘K)"
						value={query}
						onChange={event => {
							setQuery(event.target.value);
							setSelectedId(null);
						}}
						onKeyDown={event => {
							if (event.nativeEvent.isComposing) return;
							if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
								event.preventDefault();
								const next = matches[cursor + (event.key === 'ArrowDown' ? 1 : -1)];
								if (next) setSelectedId(next.id);
							} else if (event.key === 'Enter' && active) {
								event.preventDefault();
								pick(active);
							}
						}}
						data-testid="palette-input"
					/>
				</div>
				<div className="palette-list" role="listbox" id={listId} aria-label="Commands">
					{matches.map(command => (
						<button key={command.id} id={`${listId}-${command.id}`} ref={command === active ? selectedRow : null}
							type="button" role="option" tabIndex={-1} aria-selected={command === active}
							className={`palette-item${command === active ? ' active' : ''}`}
							onMouseMove={() => setSelectedId(command.id)} onClick={() => pick(command)}
							{...(command.testId ? { 'data-testid': command.testId } : {})}>
							<Icon name={command.icon} size={15} />
							<span className="t">{command.title}</span>
							{command.hint ? <span className="s">{command.hint}</span> : null}
						</button>
					))}
					{matches.length === 0 ? <p className="note" style={{ padding: '12px 16px' }}>Nothing matches.</p> : null}
				</div>
		</dialog>
	);
}
