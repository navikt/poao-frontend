import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { once } from 'node:events';
import { request as httpRequest, type Server } from 'node:http';
import { proxyMiddleware } from './proxy-middleware.js';
import { AUTHORIZATION_HEADER, WONDERWALL_ID_TOKEN_HEADER } from '../utils/auth/auth-token-utils.js';
import { routeUrl } from '../utils/utils.js';

vi.mock('../utils/logger.js', () => ({
	logger: { error: vi.fn() },
	normalizePathParams: (path: string) => path
}));

const authorization = 'Bearer synthetic-access-token';
const idToken = 'synthetic-id-token';
const payload = 'test-payload';

describe('token-fjerning ved HTTP-videresending', () => {
	const servers: Server[] = [];

	afterEach(async () => {
		await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve());
			server.closeAllConnections();
		})));
	});

	async function startServer(app: express.Application) {
		const server = app.listen(0, '127.0.0.1');
		servers.push(server);
		await once(server, 'listening');
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Testserveren mangler en TCP-adresse');
		}
		return `http://127.0.0.1:${address.port}`;
	}

	function sendPost(url: string, expectContinue: boolean) {
		return new Promise<{ status: number | undefined; body: string; continued: boolean }>((resolve, reject) => {
			let continued = false;
			// Node-klienten brukes fordi fetch avviser Expect-headeren.
			const request = httpRequest(url, {
				method: 'POST',
				headers: {
					[AUTHORIZATION_HEADER]: authorization,
					[WONDERWALL_ID_TOKEN_HEADER]: idToken,
					'x-custom-header': 'behold-meg',
					'Content-Type': 'text/plain',
					'Content-Length': Buffer.byteLength(payload),
					Connection: 'close',
					...(expectContinue ? { Expect: '100-continue' } : {})
				},
				signal: AbortSignal.timeout(2000)
			}, response => {
				const chunks: Buffer[] = [];
				response.on('data', (chunk: Buffer) => chunks.push(chunk));
				response.once('error', reject);
				response.once('end', () => resolve({
					status: response.statusCode,
					body: Buffer.concat(chunks).toString('utf8'),
					continued
				}));
			});
			request.once('error', reject);
			if (expectContinue) {
				request.once('continue', () => {
					continued = true;
					request.end(payload);
				});
				request.flushHeaders();
			} else {
				request.end(payload);
			}
		});
	}

	describe.each([
		{ name: 'Expect: 100-continue', expectContinue: true },
		{ name: 'vanlig POST', expectContinue: false }
	])('$name', ({ expectContinue }) => {
		describe.each([
			{ name: 'uten toApp', toApp: undefined },
			{ name: 'med toApp', toApp: { name: 'backend', namespace: 'test', cluster: 'dev-gcp' } }
		])('$name', ({ toApp }) => {
			it.each(['/', '/app'])('videresender riktige headere og body med context path %s', async contextPath => {
				const forwarded: { headers: Record<string, string | string[] | undefined>; method: string; url: string; body: unknown }[] = [];
				const backend = express();
				backend.use(express.text());
				backend.use((req, res) => {
					forwarded.push({ headers: req.headers, method: req.method, url: req.url, body: req.body });
					res.json({ ok: true });
				});
				const backendUrl = await startServer(backend);
				const frontend = express();
				const proxyPath = routeUrl({ path: '/api', contextPath });
				frontend.use(proxyPath, proxyMiddleware(proxyPath, {
					fromPath: '/api',
					toUrl: backendUrl,
					preserveFromPath: false,
					toApp
				}));
				const frontendUrl = await startServer(frontend);

				const response = await sendPost(`${frontendUrl}${proxyPath}/data?filter=active`, expectContinue);

				expect(response).toEqual({ status: 200, body: '{"ok":true}', continued: expectContinue });
				expect(forwarded).toHaveLength(1);
				expect(forwarded[0]).toMatchObject({
					method: 'POST',
					url: '/data?filter=active',
					body: payload
				});
				expect(forwarded[0].headers['x-custom-header']).toBe('behold-meg');
				expect(forwarded[0].headers[AUTHORIZATION_HEADER]).toBe(toApp ? authorization : undefined);
				expect(forwarded[0].headers[WONDERWALL_ID_TOKEN_HEADER]).toBe(toApp ? idToken : undefined);
			});
		});
	});

	it('beholder den eksponerte upgrade-handleren for proxyer uten toApp', () => {
		const handler = proxyMiddleware('/api', {
			fromPath: '/api',
			toUrl: 'http://backend',
			preserveFromPath: false
		});

		expect(handler).toHaveProperty('upgrade', expect.any(Function));
	});
});
