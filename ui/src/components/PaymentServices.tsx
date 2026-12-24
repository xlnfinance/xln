import { Icon } from './Icons';

const loopback = ['localhost', '127.0.0.1', '[::1]'];

export function paymentServiceLinks(config: Partial<Record<'inference' | 'shop', string | undefined>>, devHost = '') {
	const links = [];
	for (const [id, label] of [['inference', 'AI inference'], ['shop', 'Bridge Shop']] as const) {
		const raw = config[id]?.trim();
		if (!raw || !/^https?:\/\//i.test(raw) || !URL.canParse(raw)) continue;
		const url = new URL(raw);
		const allowed = loopback.includes(url.hostname) ? loopback.includes(devHost) : url.protocol === 'https:';
		if (!allowed || url.username || url.password) continue;
		if (id === 'shop') {
			if (url.pathname !== '/' || url.search || url.hash) continue;
			url.pathname = '/shop/';
		}
		links.push({ id, label, host: url.host, href: url.href });
	}
	return links;
}

const services = paymentServiceLinks({
	inference: import.meta.env['VITE_XLN_INFERENCE_URL'],
	shop: import.meta.env['VITE_XLN_BRIDGE_ORIGIN'],
}, import.meta.env.DEV && typeof window !== 'undefined' ? window.location.hostname : '');

export const hasPaymentServices = services.length > 0;

export function PaymentServices({ onDemoVpn }: { onDemoVpn?: (() => void) | undefined }) {
	if (!onDemoVpn && !hasPaymentServices) return null;
	return (
		<div role="group" aria-label="Services">
			<div className="caps pay-subhead">Services</div>
			{onDemoVpn && (
				<button type="button" className="picker-row" data-testid="pay-service-vpn"
					onMouseDown={event => event.preventDefault()} onClick={onDemoVpn}>
					<span className="picker-text">
						<span className="picker-name">VPN <span className="badge">Demo</span></span>
						<span className="picker-note">1 test USDC · Simulation only</span>
					</span>
				</button>
			)}
			{services.map(({ id, label, host, href }) => (
				<button
					key={id}
					type="button"
					className="picker-row"
					data-testid={`pay-service-${id}`}
					onMouseDown={event => event.preventDefault()}
					onClick={() => window.open(href, '_blank', 'noopener,noreferrer')}
				>
					<span className="picker-text">
						<span className="picker-name">{label} <Icon name="pay" size={14} /></span>
						<span className="picker-note">{host} · New tab</span>
					</span>
				</button>
			))}
		</div>
	);
}
