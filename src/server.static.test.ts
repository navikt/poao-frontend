import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { injectDecoratorServerSide } from '@navikt/nav-dekoratoren-moduler/ssr/index.js';
import { FallbackStrategy } from './config/base-config.js';
import { routeUrl } from './utils/utils.js';
import { logger } from './utils/logger.js';

vi.mock('express', async importOriginal => {
	const actual = await importOriginal<{ default: typeof express }>();
	const factory = vi.fn(() => {
		const app = actual.default();
		vi.spyOn(app, 'listen');
		return app;
	});
	return { ...actual, default: Object.assign(factory, actual.default) };
});

vi.mock('@navikt/nav-dekoratoren-moduler/ssr/index.js', () => ({
	injectDecoratorServerSide: vi.fn(),
	injectDecoratorServerSideDocument: vi.fn()
}));

vi.mock('./utils/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	registerProcessLogging: vi.fn(),
	normalizePathParams: (path: string) => path
}));

const originalHtml = '<!DOCTYPE html><html lang="nb"><body>original</body></html>';
const decoratedHtml = '<!DOCTYPE html><html lang="nb"><body>med dekorator</body></html>';

describe('lokal filserver med dekorator', () => {
	let serveFromPath: string;
	let server: Server | undefined;
	let signalListeners: Set<ReturnType<typeof process.listeners>[number]>;
	let defaultMaxListeners: number;

	beforeAll(async () => {
		serveFromPath = await mkdtemp(join(tmpdir(), 'poao-static-test-'));
		await Promise.all([
			writeFile(join(serveFromPath, 'index.html'), originalHtml),
			writeFile(join(serveFromPath, 'main.js'), 'window.test = true;'),
			writeFile(join(serveFromPath, 'style.css'), 'body { color: black; }'),
			writeFile(join(serveFromPath, 'image.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
		]);
	});

	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();
		vi.mocked(injectDecoratorServerSide).mockResolvedValue(decoratedHtml);
		signalListeners = new Set(process.listeners('SIGTERM'));
		defaultMaxListeners = EventEmitter.defaultMaxListeners;
	});

	afterEach(async () => {
		if (server) {
			const activeServer = server;
			await new Promise<void>((resolve, reject) => {
				activeServer.close(error => error ? reject(error) : resolve());
				activeServer.closeAllConnections();
			});
			server = undefined;
		}
		for (const listener of process.listeners('SIGTERM')) {
			if (!signalListeners.has(listener)) {
				process.removeListener('SIGTERM', listener);
			}
		}
		EventEmitter.defaultMaxListeners = defaultMaxListeners;
		vi.unstubAllEnvs();
	});

	afterAll(async () => {
		await rm(serveFromPath, { recursive: true });
	});

	async function startFrontend(contextPath: string, fallbackStrategy: FallbackStrategy, enableDekorator = true) {
		vi.stubEnv('JSON_CONFIG', JSON.stringify({
			port: 0,
			contextPath,
			serveFromPath,
			fallbackStrategy,
			dekorator: enableDekorator ? { env: 'dev', simple: true, chatbot: false } : undefined
		}));
		await import('./server.js');
		const app = vi.mocked(express).mock.results.at(-1)?.value;
		server = app && vi.mocked(app.listen).mock.results.at(-1)?.value;
		if (!server) {
			throw new Error('Frontend-serveren startet ikke');
		}
		if (!server.listening) {
			await once(server, 'listening');
		}
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Frontend-serveren mangler en TCP-adresse');
		}
		return (path: string, method = 'GET') => fetch(
			`http://127.0.0.1:${address.port}${routeUrl({ path, contextPath })}`,
			{ method, headers: { Connection: 'close' }, redirect: 'manual', signal: AbortSignal.timeout(2000) }
		);
	}

	describe.each(['/', '/app'])('context path %s', contextPath => {
		it('rendrer inngangssiden uten avsluttende skråstrek i context path', async () => {
			const request = await startFrontend(contextPath, FallbackStrategy.SERVE_INDEX_HTML);

			const response = await request('');

			expect(response.status).toBe(200);
			expect(await response.text()).toBe(decoratedHtml);
			expect(injectDecoratorServerSide).toHaveBeenCalledOnce();
		});

		it.each(['/', '/index.html'])('støtter HEAD på %s uten å sende HTML-body', async path => {
			const request = await startFrontend(contextPath, FallbackStrategy.SERVE_INDEX_HTML);

			const response = await request(path, 'HEAD');

			expect(response.status).toBe(200);
			expect(response.headers.get('content-type')).toContain('text/html');
			expect(await response.text()).toBe('');
			expect(injectDecoratorServerSide).toHaveBeenCalledOnce();
		});

		it.each(['/', '/index.html'])('rendrer %s med query-parametere', async path => {
			const request = await startFrontend(contextPath, FallbackStrategy.SERVE_INDEX_HTML);

			const response = await request(`${path}?tab=overview`);

			expect(response.status).toBe(200);
			expect(await response.text()).toBe(decoratedHtml);
			expect(injectDecoratorServerSide).toHaveBeenCalledOnce();
		});

		it('returnerer 500 når dekoratoren ikke kan rendre inngangssiden', async () => {
			const request = await startFrontend(contextPath, FallbackStrategy.SERVE_INDEX_HTML);
			vi.mocked(injectDecoratorServerSide).mockRejectedValue(new Error('syntetisk renderfeil'));

			expect((await request('/index.html')).status).toBe(500);
			expect(logger.error).toHaveBeenCalled();
		});

		describe.each(Object.values(FallbackStrategy))('fallback %s', fallbackStrategy => {
			it.each(['/', '/index.html'])('rendrer inngangssiden %s med dekorator', async path => {
				const request = await startFrontend(contextPath, fallbackStrategy);

				const response = await request(path);

				expect(response.status).toBe(200);
				expect(await response.text()).toBe(decoratedHtml);
				expect(injectDecoratorServerSide).toHaveBeenCalledWith({
					env: 'dev',
					filePath: join(serveFromPath, 'index.html'),
					params: { simple: true, chatbot: false }
				});
			});

			it.each([
				['/main.js', 'window.test = true;'],
				['/style.css', 'body { color: black; }'],
				['/image.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>']
			])('serverer eksisterende fil %s uten dekorator', async (path, content) => {
				const request = await startFrontend(contextPath, fallbackStrategy);

				const response = await request(path);

				expect(response.status).toBe(200);
				expect(await response.text()).toBe(content);
				expect(injectDecoratorServerSide).not.toHaveBeenCalled();
			});

			it('returnerer 404 for en manglende JavaScript-fil', async () => {
				const request = await startFrontend(contextPath, fallbackStrategy);

				expect((await request('/missing.js')).status).toBe(404);
				expect(injectDecoratorServerSide).not.toHaveBeenCalled();
			});

			it('rendrer ikke inngangssiden for POST-forespørsler', async () => {
				const request = await startFrontend(contextPath, fallbackStrategy);

				expect((await request('/', 'POST')).status).toBe(404);
				expect(injectDecoratorServerSide).not.toHaveBeenCalled();
			});

			it('bruker valgt fallback for en ukjent frontend-rute', async () => {
				const request = await startFrontend(contextPath, fallbackStrategy);

				const response = await request('/unknown/page');

				if (fallbackStrategy === FallbackStrategy.SERVE_INDEX_HTML) {
					expect(response.status).toBe(200);
					expect(await response.text()).toBe(decoratedHtml);
				} else if (fallbackStrategy === FallbackStrategy.REDIRECT_TO_ROOT) {
					expect(response.status).toBe(302);
					expect(response.headers.get('location')).toBe(contextPath);
				} else {
					expect(response.status).toBe(404);
				}
			});

			it('serverer inngangssiden uendret når dekoratoren er deaktivert', async () => {
				const request = await startFrontend(contextPath, fallbackStrategy, false);

				const response = await request('/index.html');

				expect(response.status).toBe(200);
				expect(await response.text()).toBe(originalHtml);
				expect(injectDecoratorServerSide).not.toHaveBeenCalled();
			});
		});
	});
});
