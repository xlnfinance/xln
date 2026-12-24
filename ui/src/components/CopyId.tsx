import { useApp } from '../runtime/store';
import { shortId } from '../runtime/format';

/**
 * An entity id or hash that copies itself on tap. The full value stays in the
 * tooltip; the visible text is the shortened form unless `full` is set. A value
 * that means nothing to a reader, such as an invitation, gets a `text` instead.
 */
export function CopyId({ value, label = 'Id', full = false, head = 10, tail = 6, className = '', text }: {
	value: string;
	label?: string;
	full?: boolean;
	head?: number;
	tail?: number;
	className?: string;
	text?: string;
}) {
	const toast = useApp(s => s.toast);
	const copied = String(value || '');
	if (!copied) return <span className={`hash ${className}`.trim()}>—</span>;
	const copy = async (): Promise<void> => {
		try {
			await navigator.clipboard.writeText(copied);
			toast(`${label} copied`);
		} catch {
			toast(`Could not copy the ${label.toLowerCase()}`, 'danger');
		}
	};
	return (
		<button type="button" className={`hash copy ${className}`.trim()} title={text ? undefined : `${copied} · tap to copy`} onClick={() => void copy()}>
			{text ?? (full ? copied : shortId(copied, head, tail))}
		</button>
	);
}
