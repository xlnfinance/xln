(function () {
	// The phone package carries no /ui/, so its wallet stays at /app.
	if (window.Capacitor && ['/', '/ui/'].includes(window.location.pathname)) {
		window.history.replaceState(null, '', '/app');
	}
	var isAppRoute = window.location.pathname === '/app' || window.location.pathname.startsWith('/app/');
	document.documentElement.setAttribute('data-xln-route-mode', isAppRoute ? 'app' : 'default');
})();
