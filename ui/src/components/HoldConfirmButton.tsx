import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';

export const HOLD_RING_RADIUS = 6;
export const HOLD_RING_CIRCUMFERENCE = 2 * Math.PI * HOLD_RING_RADIUS;
export const DEFAULT_HOLD_MS = 900;

export interface HoldConfirmButtonProps {
	holdMs?: number | undefined;
	onHoldComplete: () => void;
	onQuickClick?: (() => void) | undefined;
	disabled?: boolean | undefined;
	className?: string | undefined;
	testId?: string | undefined;
	style?: CSSProperties | undefined;
	title?: string | undefined;
	children: ReactNode;
	holdingLabel?: string | undefined;
}

/** Clamps hold progress to [0, 1] and maps it to SVG stroke-dashoffset. */
export function computeHoldRingOffset(progress: number): number {
	const clamped = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
	return HOLD_RING_CIRCUMFERENCE * (1 - clamped);
}

/** Determines how a trailing click should be routed after pointer hold state. */
export function resolveHoldClickAction(completedViaHold: boolean, disabled: boolean): 'ignore' | 'suppress' | 'quick' {
	if (disabled) return 'ignore';
	if (completedViaHold) return 'suppress';
	return 'quick';
}

/**
 * Tactile hold-to-confirm button with a 16x16 SVG progress ring and translucent fill sweep.
 * Holding for `holdMs` invokes `onHoldComplete`; quick clicks or Enter/Space invoke `onQuickClick ?? onHoldComplete`.
 */
export function HoldConfirmButton({
	holdMs = DEFAULT_HOLD_MS,
	onHoldComplete,
	onQuickClick,
	disabled = false,
	className,
	testId,
	style,
	title,
	children,
	holdingLabel,
}: HoldConfirmButtonProps) {
	const [holding, setHolding] = useState(false);
	const [progress, setProgress] = useState(0);
	const rafRef = useRef<number | null>(null);
	const completedViaHoldRef = useRef(false);
	const resetGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const onHoldCompleteRef = useRef(onHoldComplete);
	onHoldCompleteRef.current = onHoldComplete;

	const clearGuardTimer = useCallback(() => {
		if (resetGuardTimerRef.current !== null) {
			clearTimeout(resetGuardTimerRef.current);
			resetGuardTimerRef.current = null;
		}
	}, []);

	const cancelHold = useCallback(() => {
		if (rafRef.current !== null) {
			cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
		}
		setHolding(false);
		setProgress(0);
	}, []);

	useEffect(() => {
		if (disabled) {
			cancelHold();
		}
	}, [disabled, cancelHold]);

	useEffect(
		() => () => {
			if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
			clearGuardTimer();
		},
		[clearGuardTimer],
	);

	const handlePointerDown = (event: PointerEvent<HTMLButtonElement>): void => {
		if (disabled || event.button !== 0) return;
		cancelHold();
		clearGuardTimer();
		completedViaHoldRef.current = false;

		const duration = holdMs;
		if (duration <= 0) {
			completedViaHoldRef.current = true;
			resetGuardTimerRef.current = setTimeout(() => {
				completedViaHoldRef.current = false;
				resetGuardTimerRef.current = null;
			}, 120);
			onHoldCompleteRef.current();
			return;
		}

		setHolding(true);
		setProgress(0);
		const startAt = performance.now();

		const tick = (now: number): void => {
			const next = Math.min(1, (now - startAt) / duration);
			if (next >= 1) {
				rafRef.current = null;
				setHolding(false);
				setProgress(0);
				completedViaHoldRef.current = true;
				resetGuardTimerRef.current = setTimeout(() => {
					completedViaHoldRef.current = false;
					resetGuardTimerRef.current = null;
				}, 120);
				onHoldCompleteRef.current();
				return;
			}
			setProgress(next);
			rafRef.current = requestAnimationFrame(tick);
		};

		rafRef.current = requestAnimationFrame(tick);
	};

	const handleClick = (): void => {
		const action = resolveHoldClickAction(completedViaHoldRef.current, disabled);
		if (action === 'ignore') return;
		if (action === 'suppress') {
			completedViaHoldRef.current = false;
			clearGuardTimer();
			return;
		}
		cancelHold();
		(onQuickClick ?? onHoldCompleteRef.current)();
	};

	const dashOffset = computeHoldRingOffset(progress);
	const mergedClass = className ? `hold-confirm-btn ${className}${holding ? ' holding' : ''}` : `hold-confirm-btn${holding ? ' holding' : ''}`;
	const mergedStyle = {
		...style,
		'--hold-progress': progress.toFixed(4),
	} as CSSProperties;

	return (
		<button
			type="button"
			className={mergedClass}
			style={mergedStyle}
			disabled={disabled}
			title={title}
			data-testid={testId}
			data-holding={holding ? 'yes' : 'no'}
			onPointerDown={handlePointerDown}
			onPointerUp={cancelHold}
			onPointerLeave={cancelHold}
			onPointerCancel={cancelHold}
			onBlur={cancelHold}
			onClick={handleClick}
		>
			<svg
				className="hold-ring"
				width={16}
				height={16}
				viewBox="0 0 16 16"
				aria-hidden="true"
			>
				<circle
					cx={8}
					cy={8}
					r={HOLD_RING_RADIUS}
					fill="none"
					stroke="currentColor"
					strokeOpacity={0.25}
					strokeWidth={2}
				/>
				<circle
					cx={8}
					cy={8}
					r={HOLD_RING_RADIUS}
					fill="none"
					stroke="currentColor"
					strokeWidth={2}
					strokeLinecap="round"
					strokeDasharray={HOLD_RING_CIRCUMFERENCE}
					strokeDashoffset={dashOffset}
					transform="rotate(-90 8 8)"
				/>
			</svg>
			{holding && holdingLabel ? holdingLabel : children}
		</button>
	);
}
