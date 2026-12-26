/** Runtime, Entity and Account. Two inner horizontal lines at every size, including <24px. */
export function Logo({ size = 24, className }: { size?: number; className?: string }) {
	return (
		<svg width={size} height={size} viewBox="0 0 100 100" fill="none" stroke="currentColor" strokeWidth={5.2} strokeLinecap="round" strokeLinejoin="round" className={className} role="img" aria-label="xln" data-testid="logo">
			<path d="M50 8 97 90H3ZM33.4 37H66.6M18.5 63H81.5" />
		</svg>
	);
}
