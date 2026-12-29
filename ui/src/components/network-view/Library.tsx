import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { GRAPH_SCENARIOS } from '../graph3d/scenarios';
import type { RecordingEntry } from './recordings';
import { Glyph } from './TimeMachine';

const GROUPS = [['story', 'Explained step by step'], ['load', 'Live runs'], ['scenario', 'Checks of the engine']] as const;

/** What to watch: this wallet as it runs, a recording, a drawn example or a file of one's own. */
export function Library(props: {
	entries: readonly RecordingEntry[];
	title: string;
	chosen: string;
	onChoose(id: string): void;
	onFile(file: File): void;
	onLive: (() => void) | null;
	live: boolean;
	unlisted: string;
	onRetryList(): void;
}) {
	const { entries, title, chosen, onChoose, onFile, onLive, live, unlisted, onRetryList } = props;
	const navigate = useNavigate();
	const [open, setOpen] = useState(false);
	const [wanted, setWanted] = useState('');
	const root = useRef<HTMLDivElement>(null);
	const file = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (!open) return;
		const close = (event: Event): void => {
			if (event instanceof KeyboardEvent ? event.key === 'Escape' : !root.current?.contains(event.target as Node)) setOpen(false);
		};
		window.addEventListener('pointerdown', close);
		window.addEventListener('keydown', close);
		return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', close); };
	}, [open]);
	const matches = (words: string): boolean => words.toLowerCase().includes(wanted.trim().toLowerCase());
	const drawn = GRAPH_SCENARIOS.filter(({ title: name, summary }) => matches(`${name} ${summary}`));
	const found = entries.filter(({ title: name, see }) => matches(`${name} ${see}`));
	return (
		<div className="nv-library" ref={root}>
			<button type="button" className="nv-title" aria-expanded={open} data-testid="network-library" onClick={() => { setOpen(!open); setWanted(''); }}>
				<span>{title}</span><Glyph d="M7 10l5 5 5-5" />
			</button>
			{open && (
				<div className="nv-menu nv-glass" role="listbox" aria-label="Recordings">
					{entries.length > 8 && <input autoFocus type="search" aria-label="Find a recording" placeholder="Find a recording" value={wanted} onChange={event => setWanted(event.target.value)} />}
					<div className="nv-menu-list">
						{unlisted && (
							<div role="alert">
								<p>The public recordings are not available here. <code>{unlisted}</code></p>
								<button type="button" className="nv-open" onClick={onRetryList}>Retry list</button>
							</div>
						)}
						{onLive && matches('my wallet live now') && (
							<section>
								<h3>Now</h3>
								<button type="button" role="option" aria-selected={live} data-testid="recording-live" onClick={() => { setOpen(false); onLive(); }}>
									<strong>My wallet, live</strong><span>Your own accounts, redrawn with every change</span>
								</button>
							</section>
						)}
						{GROUPS.map(([kind, name]) => {
							const group = found.filter(entry => entry.kind === kind);
							return group.length > 0 && (
								<section key={kind}>
									<h3>{name}</h3>
									{group.map(entry => (
										<button key={entry.id} type="button" role="option" aria-selected={entry.id === chosen} data-testid={`recording-${entry.id}`} onClick={() => { setOpen(false); onChoose(entry.id); }}>
											<strong>{entry.title}</strong>
											<span>{entry.see}</span>
											<small>{entry.participants} participants{entry.runtimes > 1 ? ` · ${entry.runtimes} nodes merged` : ''}</small>
										</button>
									))}
								</section>
							);
						})}
						{drawn.length > 0 && (
							<section>
								<h3>Drawn examples, not recorded</h3>
								{drawn.map(({ id, title: name, summary }) => (
									<button key={id} type="button" role="option" aria-selected={false} data-testid={`drawn-${id}`} onClick={() => navigate(`/graph3d/drawn?scenario=${id}`)}><strong>{name}</strong><span>{summary}</span></button>
								))}
							</section>
						)}
						{!unlisted && found.length === 0 && drawn.length === 0 && <p>Nothing with these words.</p>}
					</div>
					<button type="button" className="nv-open" data-testid="network-open-file" onClick={() => file.current?.click()}>Open a file…</button>
					<input ref={file} type="file" aria-label="Open a recording" accept=".xln" hidden onChange={event => { const [picked] = event.target.files ?? []; event.target.value = ''; if (picked) { setOpen(false); onFile(picked); } }} />
				</div>
			)}
		</div>
	);
}
