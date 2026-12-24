/** Runtime, Entity and Account. The Dock and menu use this same silhouette. */
export function Logo({ size = 24, className }: { size?: number; className?: string }) {
	return (
		<svg width={size} height={size} viewBox="0 0 100 100" fill="currentColor" className={className} role="img" aria-label="xln" data-testid="logo">
			<use href={`${import.meta.env.BASE_URL}icon.svg#mark`} />
		</svg>
	);
}
