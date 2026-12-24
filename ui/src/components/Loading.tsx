type Props = { label: string; rows?: number; size?: 'line' | 'amount' | 'page' };

/** Holds the place of what is being read. The words are read aloud at once and appear when the wait gets long. */
export function Loading({ label, rows = 1, size }: Props) {
	return (
		<span className={size ? `loading ${size}` : 'loading'} role="status">
			<span>{label}</span>
			{Array.from({ length: rows }, (_, row) => <i key={row} />)}
		</span>
	);
}
