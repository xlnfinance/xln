(function () {
	// The phone package carries no /ui/, so its wallet stays at /app.
	if (window.Capacitor && ['/', '/ui/'].includes(window.location.pathname)) {
		window.history.replaceState(null, '', '/app');
	}
	var isAppRoute = window.location.pathname === '/app' || window.location.pathname.startsWith('/app/');
	document.documentElement.setAttribute('data-xln-route-mode', isAppRoute ? 'app' : 'default');
	// The landing and install pages show the saved colours from the first paint on. Light is the default.
	if (['/', '/install', '/v/2'].includes(window.location.pathname)) {
		var dark = window.localStorage.getItem('xln-ui-theme') === 'dark';
		document.documentElement.setAttribute('data-site', dark ? 'dark' : 'light');
		document.querySelector('meta[name="theme-color"]').content = dark ? '#161616' : '#f4f4f5';
	}
})();
