import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import {
	expiresIn,
	requestAzureOboToken,
	requestTokenxOboToken,
	validateAzureToken,
	validateIdportenToken
} from '@navikt/oasis';
import { LoginProviderType } from './config/auth-config.js';
import { resolveProxyConfig } from './config/proxy-config.js';
import type { JsonConfig } from './config/app-config-resolver.js';
import { WONDERWALL_ID_TOKEN_HEADER } from './utils/auth/auth-token-utils.js';
import { routeUrl } from './utils/utils.js';
import { createTokenStore } from './utils/auth/tokenStore/token-store.js';

vi.mock('@navikt/oasis', async importOriginal => {
	const actual = await importOriginal<typeof import('@navikt/oasis')>();
	return {
		...actual,
		expiresIn: vi.fn(),
		validateAzureToken: vi.fn(),
		validateIdportenToken: vi.fn(),
		requestAzureOboToken: vi.fn(),
		requestTokenxOboToken: vi.fn()
	};
});

vi.mock('./utils/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	registerProcessLogging: vi.fn(),
	normalizePathParams: (path: string) => path
}));

vi.mock('./utils/auth/tokenStore/token-store.js', async importOriginal => {
	const actual = await importOriginal<typeof import('./utils/auth/tokenStore/token-store.js')>();
	return { ...actual, createTokenStore: vi.fn(actual.createTokenStore) };
});

const accessToken = 'test-access-token';
const idToken = 'test-id-token';
const oboToken = 'test-obo-token';
const toApp = { name: 'backend', namespace: 'test', cluster: 'dev-gcp' };

interface ForwardedRequest {
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
}

describe('proxy med valgfri toApp', () => {
	const servers: Server[] = [];
	let forwardedRequests: ForwardedRequest[];
	let signalListeners: Set<ReturnType<typeof process.listeners>[number]>;
	let defaultMaxListeners: number;

	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();
		forwardedRequests = [];
		signalListeners = new Set(process.listeners('SIGTERM'));
		defaultMaxListeners = EventEmitter.defaultMaxListeners;
		vi.mocked(expiresIn).mockReturnValue(3600);
		vi.mocked(validateAzureToken).mockResolvedValue({ ok: true, payload: {} });
		vi.mocked(validateIdportenToken).mockResolvedValue({ ok: true, payload: {} });
		vi.mocked(requestAzureOboToken).mockResolvedValue({ ok: true, token: oboToken });
		vi.mocked(requestTokenxOboToken).mockResolvedValue({ ok: true, token: oboToken });
	});

	afterEach(async () => {
		await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve());
			server.closeAllConnections();
		})));
		for (const listener of process.listeners('SIGTERM')) {
			if (!signalListeners.has(listener)) {
				process.removeListener('SIGTERM', listener);
			}
		}
		EventEmitter.defaultMaxListeners = defaultMaxListeners;
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	function serverUrl(server: Server) {
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Testserveren mangler en TCP-adresse');
		}
		return `http://127.0.0.1:${address.port}`;
	}

	async function startFrontend(
		loginProvider: LoginProviderType | undefined,
		contextPath: string,
		proxies: JsonConfig.Proxy[]
	) {
		const backend = express();
		backend.use((req, res) => {
			forwardedRequests.push({ method: req.method, url: req.url, headers: req.headers });
			res.json({ ok: true });
		});
		const backendServer = backend.listen(0, '127.0.0.1');
		servers.push(backendServer);
		await once(backendServer, 'listening');

		vi.stubEnv('JSON_CONFIG', JSON.stringify({
			port: 0,
			contextPath,
			auth: loginProvider ? { loginProvider } : undefined,
			proxies: proxies.map(proxy => ({ ...proxy, toUrl: serverUrl(backendServer) }))
		}));

		// Kjør oppstarten i server.ts, ikke en kopi av proxy-oppsettet i testen.
		const listen = vi.spyOn(express.application, 'listen');
		await import('./server.js');
		const frontendServer = listen.mock.results.at(-1)?.value;
		if (!frontendServer) {
			throw new Error('Frontend-serveren startet ikke med den oppgitte proxy-konfigurasjonen');
		}
		servers.push(frontendServer);
		if (!frontendServer.listening) {
			await once(frontendServer, 'listening');
		}

		return (path: string, headers: Record<string, string> = {}) => fetch(
			`${serverUrl(frontendServer)}${routeUrl({ path, contextPath })}`,
			{ headers: { ...headers, Connection: 'close' }, signal: AbortSignal.timeout(2000) }
		);
	}

	async function expectSuccessfulResponse(response: Response) {
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
	}

	function expectNoTokenExchange() {
		expect(validateAzureToken).not.toHaveBeenCalled();
		expect(validateIdportenToken).not.toHaveBeenCalled();
		expect(requestAzureOboToken).not.toHaveBeenCalled();
		expect(requestTokenxOboToken).not.toHaveBeenCalled();
	}

	it.each(['/', '/app'])('fjerner tokens uten toApp også uten auth-konfigurasjon med context path %s', async contextPath => {
		const request = await startFrontend(undefined, contextPath, [{ fromPath: '/public' }]);

		const response = await request('/public/data', {
			Authorization: `Bearer ${accessToken}`,
			[WONDERWALL_ID_TOKEN_HEADER]: idToken
		});

		await expectSuccessfulResponse(response);
		expect(forwardedRequests).toHaveLength(1);
		expect(forwardedRequests[0].headers.authorization).toBeFalsy();
		expect(forwardedRequests[0].headers[WONDERWALL_ID_TOKEN_HEADER]).toBeFalsy();
		expect(createTokenStore).not.toHaveBeenCalled();
		expectNoTokenExchange();
	});

	function expectScopedTokenExchange(loginProvider: LoginProviderType, appName = 'backend') {
		if (loginProvider === LoginProviderType.AZURE_AD) {
			expect(validateAzureToken).toHaveBeenCalledWith(accessToken);
			expect(requestAzureOboToken).toHaveBeenCalledWith(accessToken, `api://dev-gcp.test.${appName}/.default`);
			expect(validateIdportenToken).not.toHaveBeenCalled();
			expect(requestTokenxOboToken).not.toHaveBeenCalled();
		} else {
			expect(validateIdportenToken).toHaveBeenCalledWith(accessToken);
			expect(requestTokenxOboToken).toHaveBeenCalledWith(accessToken, `dev-gcp:test:${appName}`);
			expect(validateAzureToken).not.toHaveBeenCalled();
			expect(requestAzureOboToken).not.toHaveBeenCalled();
		}
	}

	it('godtar en proxy-konfigurasjon uten toApp', () => {
		const config = resolveProxyConfig([{ fromPath: '/public', toUrl: 'http://backend' }]);

		expect(config.proxies).toHaveLength(1);
		expect(config.proxies[0].toApp).toBeUndefined();
	});

	it.each([
		{ name: 'backend' },
		{ namespace: 'test' },
		{ cluster: 'dev-gcp' }
	])('avviser en delvis utfylt toApp: %j', partialToApp => {
		expect(() => resolveProxyConfig([
			{ fromPath: '/protected', toUrl: 'http://backend', toApp: partialToApp }
		])).toThrow();
	});

	describe.each(Object.values(LoginProviderType))('innlogging med %s', loginProvider => {
		describe.each(['/', '/app'])('context path %s', contextPath => {
			it('starter og videresender uten token når toApp er utelatt', async () => {
				const request = await startFrontend(loginProvider, contextPath, [{ fromPath: '/public' }]);

				const response = await request('/public/data?filter=active');

				await expectSuccessfulResponse(response);
				expect(forwardedRequests).toHaveLength(1);
				expect(forwardedRequests[0].url).toBe('/data?filter=active');
				expect(forwardedRequests[0].headers.authorization).toBeFalsy();
				expect(createTokenStore).not.toHaveBeenCalled();
				expectNoTokenExchange();
			});

			it('videresender ikke tilgangstoken eller ID-token til en proxy uten toApp', async () => {
				const request = await startFrontend(loginProvider, contextPath, [{ fromPath: '/public' }]);

				const response = await request('/public/data', {
					Authorization: `Bearer ${accessToken}`,
					[WONDERWALL_ID_TOKEN_HEADER]: idToken,
					'x-custom-header': 'behold-meg'
				});

				await expectSuccessfulResponse(response);
				expect(forwardedRequests).toHaveLength(1);
				expect(forwardedRequests[0].headers.authorization).toBeFalsy();
				expect(forwardedRequests[0].headers[WONDERWALL_ID_TOKEN_HEADER]).toBeFalsy();
				expect(forwardedRequests[0].headers['x-custom-header']).toBe('behold-meg');
				expect(createTokenStore).not.toHaveBeenCalled();
				expectNoTokenExchange();
			});

			it('støtter proxyer både med og uten toApp i samme applikasjon', async () => {
				const request = await startFrontend(loginProvider, contextPath, [
					{ fromPath: '/public' },
					{ fromPath: '/protected', toApp }
				]);

				const publicResponse = await request('/public/data');
				await expectSuccessfulResponse(publicResponse);
				expectNoTokenExchange();

				const protectedResponse = await request('/protected/data', {
					Authorization: `Bearer ${accessToken}`
				});
				await expectSuccessfulResponse(protectedResponse);
				expect(forwardedRequests).toHaveLength(2);
				expect(forwardedRequests[0].headers.authorization).toBeFalsy();
				expect(forwardedRequests[1].headers.authorization).toBe(`Bearer ${oboToken}`);
				expect(createTokenStore).toHaveBeenCalledOnce();
				expectScopedTokenExchange(loginProvider);
			});

			it('krever fortsatt token for proxyer med toApp', async () => {
				const request = await startFrontend(loginProvider, contextPath, [{ fromPath: '/protected', toApp }]);

				const response = await request('/protected/data');

				expect(response.status).toBe(401);
				expect(forwardedRequests).toHaveLength(0);
				expectNoTokenExchange();
			});

			it('deler ett tokenlager mellom flere OBO-proxyer', async () => {
				const request = await startFrontend(loginProvider, contextPath, [
					{ fromPath: '/protected', toApp },
					{ fromPath: '/other', toApp: { ...toApp, name: 'other-backend' } }
				]);

				for (const path of ['/protected/data', '/other/data']) {
					const response = await request(path, { Authorization: `Bearer ${accessToken}` });
					await expectSuccessfulResponse(response);
				}

				expect(createTokenStore).toHaveBeenCalledOnce();
				expect(forwardedRequests.map(request => request.headers.authorization)).toEqual([
					`Bearer ${oboToken}`,
					`Bearer ${oboToken}`
				]);
				expectScopedTokenExchange(loginProvider);
				expectScopedTokenExchange(loginProvider, 'other-backend');
			});

			it('bytter fortsatt token til riktig scope for proxyer med toApp', async () => {
				const request = await startFrontend(loginProvider, contextPath, [{ fromPath: '/protected', toApp }]);

				const response = await request('/protected/data', {
					Authorization: `Bearer ${accessToken}`,
					[WONDERWALL_ID_TOKEN_HEADER]: idToken
				});

				await expectSuccessfulResponse(response);
				expect(forwardedRequests).toHaveLength(1);
				expect(forwardedRequests[0].headers.authorization).toBe(`Bearer ${oboToken}`);
				expect(forwardedRequests[0].headers[WONDERWALL_ID_TOKEN_HEADER]).toBeFalsy();
				expectScopedTokenExchange(loginProvider);
			});
		});
	});
});
