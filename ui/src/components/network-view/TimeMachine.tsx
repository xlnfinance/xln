import { useMemo, useRef, type PointerEvent } from 'react';
import type { NewsKind, Step } from './playback';
import { must } from './must';

const SPEEDS = [0.5, 1, 2, 4] as const;

type Shortcut = Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey'>;

/** Leave navigation, assistive shortcuts and text composition to the browser. */
export const playbackKey = (event: Shortcut): string =>
	event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ? '' : event.key;

const MOST_BARS = 140;
const RANK: Record<NewsKind, number> = { none: 0, money: 1, chain: 2, dispute: 3 };

type Bar = { from: number; to: number; size: number; kind: NewsKind };

/** The whole recording as a skyline: a bar is a stretch of time, its height how many accounts moved in it. */
const skyline = (steps: readonly Step[]): Bar[] => {
	const count = Math.min(MOST_BARS, steps.length);
	const bars = Array.from({ length: count }, (_, index): Bar => {
		const from = Math.floor((index * steps.length) / count);
		const to = Math.floor(((index + 1) * steps.length) / count) - 1;
		const inside = steps.slice(from, to + 1);
		return {
			from, to, size: inside.reduce((sum, { accounts, entities }) => sum + accounts.length + entities.length, 0),
			kind: inside.reduce<NewsKind>((top, { news }) => (RANK[news] > RANK[top] ? news : top), 'none'),
		};
	});
	const highest = Math.max(1, ...bars.map(({ size }) => size));
	return bars.map(bar => ({ ...bar, size: 0.16 + 0.84 * Math.sqrt(bar.size / highest) }));
};

const clock = (milliseconds: number): string => {
	const seconds = Math.max(0, Math.round(milliseconds / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

export function TimeMachine(props: {
	steps: readonly Step[]; at: number; playing: boolean; speed: number;
	onAt(at: number): void; onPlaying(playing: boolean): void; onSpeed(speed: number): void;
}) {
	const { steps, at, playing, speed, onAt, onPlaying, onSpeed } = props;
	const bars = useMemo(() => skyline(steps), [steps]);
	const track = useRef<HTMLDivElement>(null);
	const start = must(steps[0], 'first step').event.timestamp;
	const current = must(steps[at], 'step').event;
	const share = steps.length > 1 ? at / (steps.length - 1) : 1;
	/** A scenario counts its frames instead of time. */
	const timed = must(steps.at(-1), 'last step').event.timestamp > 1_000_000_000_000;
	const scrub = (event: PointerEvent): void => {
		const rect = must(track.current, 'track').getBoundingClientRect();
		onPlaying(false);
		onAt(Math.round(Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) * (steps.length - 1)));
	};
	return (
		<div className="nv-time" data-testid="network-time">
			<div className="nv-transport">
				<button type="button" className="nv-round" aria-label="Previous step" disabled={at === 0} onClick={() => { onPlaying(false); onAt(at - 1); }}><Glyph d="M15 6l-6 6 6 6" /></button>
				<button type="button" className="nv-round nv-play" aria-label={playing ? 'Pause' : 'Play'} data-testid="network-play" onClick={() => onPlaying(!playing)}>
					{playing ? <Glyph d="M9 6v12M15 6v12" /> : <Glyph d="M9 6l9 6-9 6z" solid />}
				</button>
				<button type="button" className="nv-round" aria-label="Next step" disabled={at === steps.length - 1} onClick={() => { onPlaying(false); onAt(at + 1); }}><Glyph d="M9 6l6 6-6 6" /></button>
			</div>
			<div
				ref={track} className="nv-track" role="slider" tabIndex={0} aria-label="Time" aria-valuemin={1} aria-valuemax={steps.length} aria-valuenow={at + 1}
				aria-valuetext={`Step ${at + 1} of ${steps.length}, frame ${current.height}`}
				onKeyDown={event => {
					const key = playbackKey(event.nativeEvent);
					const last = steps.length - 1;
					let next: number;
					switch (key) {
						case 'Home': next = 0; break;
						case 'End': next = last; break;
						case 'ArrowUp': case 'ArrowRight': next = Math.min(last, at + 1); break;
						case 'ArrowDown': case 'ArrowLeft': next = Math.max(0, at - 1); break;
						default: return;
					}
					event.preventDefault();
					onPlaying(false);
					onAt(next);
				}}
				onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); scrub(event); }}
				onPointerMove={event => { if (event.buttons === 1) scrub(event); }}
			>
				{bars.map(bar => (
					<i key={bar.from} className={`nv-bar is-${bar.kind}${at >= bar.from ? ' is-past' : ''}`} style={{ height: `${bar.size * 100}%` }} />
				))}
				<b className="nv-head" style={{ left: `${share * 100}%` }} />
			</div>
			<div className="nv-count">
				<strong>{at + 1}</strong> / {steps.length}
				{timed && <span>{clock(current.timestamp - start)}</span>}
			</div>
			<button
				type="button" className="nv-speed" aria-label={`Speed ${speed}×`} data-testid="network-speed"
				onClick={() => onSpeed(SPEEDS.find(faster => faster > speed) ?? SPEEDS[0])}
			>{speed}×</button>
		</div>
	);
}

export function Glyph({ d, solid = false }: { d: string; solid?: boolean }) {
	return (
		<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill={solid ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>
	);
}
