import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { IncomingMessage, ServerResponse, type Server } from 'node:http';
import { Socket } from 'node:net';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { proxyMiddleware } from './proxy-middleware.js';
import { logger } from '../utils/logger.js';
import { CALL_ID, CONSUMER_ID } from './tracingMiddleware.js';
import type { Proxy } from '../config/proxy-config.js';

vi.mock('http-proxy-middleware', async importOriginal => {
	const actual = await importOriginal<typeof import('http-proxy-middleware')>();
	return {
		...actual,
		createProxyMiddleware: vi.fn(actual.createProxyMiddleware)
	};
});

vi.mock('../utils/logger.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../utils/logger.js')>();
	return { ...actual, logger: { error: vi.fn() } };
});

const proxy: Proxy = {
	fromPath: '/api',
	toUrl: 'http://127.0.0.1',
	preserveFromPath: false,
	toApp: { name: 'backend', namespace: 'test', cluster: 'dev-gcp' }
};

describe('proxyMiddleware', () => {
	const servers: Server[] = [];

	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(async () => {
		await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve());
			server.closeAllConnections();
		})));
	});

	async function startServer(app: express.Application) {
		const server = app.listen(0, '127.0.0.1');
		await new Promise<void>((resolve, reject) => {
			server.once('listening', resolve);
			server.once('error', reject);
		});
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Testserveren mangler en TCP-adresse');
		}
		servers.push(server);
		return { server, url: `http://127.0.0.1:${address.port}` };
	}

	async function requestThroughProxy(toUrl: string) {
		const app = express();
		app.use('/api', proxyMiddleware('/api', { ...proxy, toUrl }));
		const frontend = await startServer(app);

		return fetch(`${frontend.url}/api/resource`, {
			signal: AbortSignal.timeout(2000)
		});
	}

	function createErrorHandler() {
		proxyMiddleware('/api', proxy);
		const options = vi.mocked(createProxyMiddleware).mock.calls.at(-1)?.[0];
		const handler = options?.on?.error;
		if (!handler) {
			throw new Error('Proxyen mangler en feilhandler');
		}
		return handler;
	}

	function createRequest() {
		const request = new IncomingMessage(new Socket());
		request.url = '/resource/123?query=private';
		Object.defineProperty(request, 'path', { value: '/resource/123' });
		request.headers[CALL_ID] = 'test-call-id';
		request.headers[CONSUMER_ID] = 'test-consumer';
		return request;
	}

	it('returnerer 502 uten interne feildetaljer ved avvist backend-forbindelse', async () => {
		const target = await startServer(express());
		await new Promise<void>((resolve, reject) => {
			target.server.close(error => error ? reject(error) : resolve());
		});
		servers.splice(servers.indexOf(target.server), 1);
		const response = await requestThroughProxy(target.url);

		expect(response.status).toBe(502);
		expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
		expect(await response.text()).toBe('Bad Gateway');
		expect(logger.error).toHaveBeenCalled();
	});

	it('avslutter svaret med 502 dersom backend lukker forbindelsen uten svar', async () => {
		const targetApp = express();
		targetApp.use(req => req.socket.destroy());
		const target = await startServer(targetApp);
		const response = await requestThroughProxy(target.url);

		expect(response.status).toBe(502);
		expect(await response.text()).toBe('Bad Gateway');
	});

	it('logger sporingsinformasjon og avslutter et HTTP-svar som ikke er startet', () => {
		const handler = createErrorHandler();
		const request = createRequest();
		const response = new ServerResponse(request);
		const error = new Error('syntetisk proxyfeil');

		handler(error, request, response);

		expect(response.statusCode).toBe(502);
		expect(response.writableEnded).toBe(true);
		expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
			path: '/resource/<id>',
			callId: 'test-call-id',
			consumerId: 'test-consumer'
		}));
	});

	it('lukker et startet HTTP-svar uten å skrive nye headere eller feilmelding', () => {
		const handler = createErrorHandler();
		const request = createRequest();
		const response = new ServerResponse(request);
		response.writeHead(200);
		const writeHead = vi.spyOn(response, 'writeHead');
		const end = vi.spyOn(response, 'end');
		const destroy = vi.spyOn(response, 'destroy');

		handler(new Error('syntetisk proxyfeil'), request, response);

		expect(writeHead).not.toHaveBeenCalled();
		expect(end).not.toHaveBeenCalled();
		expect(destroy).toHaveBeenCalledOnce();
	});

	it('lukker en socket ved proxyfeil', () => {
		const handler = createErrorHandler();
		const socket = new Socket();

		handler(new Error('syntetisk proxyfeil'), createRequest(), socket);

		expect(socket.destroyed).toBe(true);
	});

	it('håndterer upgrade-forespørsler uten Express-path og uten å logge query', () => {
		const handler = createErrorHandler();
		const request = new IncomingMessage(new Socket());
		request.url = '/resource/123?query=private';
		const socket = new Socket();

		handler(new Error('syntetisk proxyfeil'), request, socket);

		expect(socket.destroyed).toBe(true);
		expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
			path: '/resource/<id>'
		}));
	});
});
