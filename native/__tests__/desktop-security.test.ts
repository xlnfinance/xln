import { createRequire } from 'node:module';
import { describe, expect, test } from 'bun:test';

const require = createRequire(import.meta.url);
const {
	buildDesktopCsp,
	isAllowedExternalUrl,
	paymentNotification,
	setDesktopSecurityHeaders,
} = require('../desktop/security.cjs') as {
	buildDesktopCsp: () => string;
	isAllowedExternalUrl: (url: string) => boolean;
	paymentNotification: (unread: unknown) => { title: string; body: string };
	setDesktopSecurityHeaders: (res: { setHeader(name: string, value: string): void }) => void;
};

describe('desktop shell security policy', () => {
	test('CSP keeps scripts local and allows runtime network connections', () => {
		const csp = buildDesktopCsp();
		expect(csp).toContain("default-src 'self'");
		expect(csp).toContain("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'");
		expect(csp).toContain("connect-src 'self'");
		expect(csp).not.toContain('plausible.io');
	});

	test('external opener rejects local files and script URLs', () => {
		expect(isAllowedExternalUrl('https://xln.finance/docs')).toBe(true);
		expect(isAllowedExternalUrl('http://localhost:5173/app')).toBe(true);
		expect(isAllowedExternalUrl('mailto:ops@xln.finance')).toBe(true);
		expect(isAllowedExternalUrl('file:///Users/alice/.ssh/id_rsa')).toBe(false);
		expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false);
		expect(isAllowedExternalUrl('xln://pay?amount=1')).toBe(false);
	});

	test('only a local count can reach the lock screen', () => {
		expect(paymentNotification(1)).toEqual({ title: 'Xln Wallet', body: '1 new payment. Open your wallet to review.' });
		expect(paymentNotification(2).body).toBe('2 new payments. Open your wallet to review.');
		for (const invalid of [0, -1, NaN, 1.5, '1', { title: 'Pay 42 USDC', body: 'Sender' }]) {
			expect(() => paymentNotification(invalid)).toThrow('XLN_DESKTOP_COUNT_INVALID');
		}
	});

	test('sets browser hardening headers', () => {
		const headers = new Map<string, string>();
		setDesktopSecurityHeaders({
			setHeader(name: string, value: string) {
				headers.set(name, value);
			},
		});
		expect(headers.get('Content-Security-Policy')).toContain("object-src 'none'");
		expect(headers.get('Permissions-Policy')).toContain('camera=()');
		expect(headers.get('Referrer-Policy')).toBe('no-referrer');
	});
});
