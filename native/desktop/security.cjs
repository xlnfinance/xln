const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

function buildDesktopCsp() {
	return [
		"default-src 'self'",
		"base-uri 'self'",
		"object-src 'none'",
		"frame-ancestors 'none'",
		"form-action 'self'",
		"script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:",
		"font-src 'self' data:",
		"worker-src 'self' blob:",
		"connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* https: wss:",
	].join('; ');
}

function setDesktopSecurityHeaders(res) {
	res.setHeader('Content-Security-Policy', buildDesktopCsp());
	res.setHeader('Permissions-Policy', [
		'camera=()',
		'microphone=()',
		'geolocation=()',
		'payment=()',
		'usb=()',
		'serial=()',
		'bluetooth=()',
	].join(', '));
	res.setHeader('Referrer-Policy', 'no-referrer');
	res.setHeader('X-Content-Type-Options', 'nosniff');
}

function isAllowedExternalUrl(url) {
	try {
		const parsed = new URL(url);
		return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol);
	} catch {
		return false;
	}
}

// The renderer can signal a receipt but cannot supply text for the lock screen.
function paymentNotification(unread) {
	if (!Number.isSafeInteger(unread) || unread < 1) throw new Error('XLN_DESKTOP_COUNT_INVALID');
	return { title: 'Xln Wallet', body: `${unread} new payment${unread === 1 ? '' : 's'}. Open your wallet to review.` };
}

module.exports = {
	buildDesktopCsp,
	isAllowedExternalUrl,
	paymentNotification,
	setDesktopSecurityHeaders,
};
