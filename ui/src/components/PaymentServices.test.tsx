import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { DemoVpn } from './DemoVpn';
import { PaymentServices, paymentServiceLinks } from './PaymentServices';

test('only an eligible wallet offers the local VPN simulation and confirmation comes before the sample', () => {
	const unexpected = () => { throw new Error('Unexpected action during render'); };
	expect(renderToStaticMarkup(<PaymentServices />)).not.toContain('pay-service-vpn');
	const menu = renderToStaticMarkup(<PaymentServices onDemoVpn={unexpected} />);
	expect(menu).toContain('pay-service-vpn');
	expect(menu).toContain('1 test USDC · Simulation only');
	const review = renderToStaticMarkup(<DemoVpn onClose={unexpected} />);
	expect(review).toContain('1 test USDC');
	expect(review).toContain('Demo · Simulate payment');
	expect(review).not.toContain('demo-vpn-config');
	expect(review).not.toContain('demo-vpn-download');
});

test('only configured storefronts appear, with the seller’s exact URL and Bridge shop path', () => {
	expect(paymentServiceLinks({})).toEqual([]);
	const links = paymentServiceLinks({
		inference: 'https://ai.example.test:8443/orders',
		shop: 'https://bridge.example.test',
	});
	expect(links.map(({ id, host, href }) => [id, host, href])).toEqual([
		['inference', 'ai.example.test:8443', 'https://ai.example.test:8443/orders'],
		['shop', 'bridge.example.test', 'https://bridge.example.test/shop/'],
	]);
});

test('HTTP needs a loopback service and a local development wallet', () => {
	const shop = 'http://127.0.0.1:8087';
	expect(paymentServiceLinks({ shop })).toEqual([]);
	expect(paymentServiceLinks({ shop }, 'wallet.example.test')).toEqual([]);
	expect(paymentServiceLinks({ shop }, 'localhost')[0]?.href).toBe(shop + '/shop/');
	expect(paymentServiceLinks({ inference: 'http://ai.example.test' }, 'localhost')).toEqual([]);
});

test('invalid URLs, credentials and a Bridge URL with a path never become payment options', () => {
	expect(paymentServiceLinks({
		inference: 'https://user:pass@ai.example.test',
		shop: 'https://bridge.example.test/login',
	})).toEqual([]);
	expect(paymentServiceLinks({ shop: 'not a URL' })).toEqual([]);
});
