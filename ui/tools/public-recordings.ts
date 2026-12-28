import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin, PreviewServer, ViteDevServer } from 'vite';

const FOLDER = fileURLToPath(new URL('../../frontend/static/recordings/', import.meta.url));
const NAME = /^\/recordings\/([a-z0-9][a-z0-9-]*\.(?:xln|json))$/;

/** The site serves /recordings beside the wallet. A wallet that runs alone, in development or in a test, serves the same folder. */
export function publicRecordings(): Plugin {
	const install = ({ middlewares }: Pick<ViteDevServer | PreviewServer, 'middlewares'>): void => {
		middlewares.use((req, res, next) => {
			const { pathname } = new URL(req.url ?? '/', 'http://localhost');
			if (!pathname.startsWith('/recordings/')) return next();
			res.setHeader('Access-Control-Allow-Origin', '*');
			const file = join(FOLDER, NAME.exec(pathname)?.[1] ?? '.missing');
			stat(file).then(
				() => {
					res.setHeader('Content-Type', file.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/octet-stream');
					res.setHeader('Cache-Control', 'no-store');
					createReadStream(file).pipe(res);
				},
				() => { res.statusCode = 404; res.end('Recording not found'); },
			);
		});
	};
	return { name: 'xln-public-recordings', configureServer: install, configurePreviewServer: install };
}
