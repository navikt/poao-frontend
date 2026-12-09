import { describe, expect, it, vi } from 'vitest';
import { Request, Response } from 'express';
import { redirectRoute } from './redirect-route.js';
import express from 'express';
import { once } from 'node:events';
import { parse } from 'node:querystring';
import { routeUrl } from '../utils/utils.js';
import type { RedirectRouterConfig } from './redirect-route.js';
import http from 'node:http';

function createRequest(path: string, query = ''): Request {
	return { path, originalUrl: path + query, query: parse(query.slice(1)) } as Request;
}

function createResponse() {
	const redirect = vi.fn();
	const sendStatus = vi.fn();
	const response: Partial<Response> = { redirect, sendStatus };

	return { redirect, sendStatus, response: response as Response };
}

describe('redirectRoute', () => {
	it('should preserve the request path and query parameters', () => {
		const { redirect, response } = createResponse();
		const route = redirectRoute({
			fromPath: '/old',
			to: 'https://example.com/base',
			preserveContextPath: true
		});

		route(createRequest('/next', '?foo=123&bar=456'), response);

		expect(redirect).toHaveBeenCalledWith('https://example.com/base/next?foo=123&bar=456');
	});

	it('should replace a wildcard context path', () => {
		const { redirect, response } = createResponse();
		const route = redirectRoute({
			fromPath: '/old/*',
			to: '/new',
			preserveContextPath: false
		});

		route(createRequest('/old/next'), response);

		expect(redirect).toHaveBeenCalledWith('/new/next');
	});

	it('should use the configured target for a route without a wildcard', () => {
		const { redirect, response } = createResponse();
		const route = redirectRoute({
			fromPath: '/old',
			to: '/new',
			preserveContextPath: false
		});

		route(createRequest('/old'), response);

		expect(redirect).toHaveBeenCalledWith('/new');
	});

	it.each([
		'?next=%2Fa%3Fx%3D1%26y%3D2',
		'?q=%23section',
		'?q=a%2Bb&q=a+b',
		'?tab=1&tab=2&empty=&flag'
	])('beholder den opprinnelige queryen %s', query => {
		const { redirect, response } = createResponse();
		const route = redirectRoute({
			fromPath: '/old',
			to: '/new',
			preserveContextPath: false
		});

		route(createRequest('/old', query), response);

		expect(redirect).toHaveBeenCalledWith('/new' + query);
	});

	it.each([
		['/new?lang=nb', '?tab=1', '/new?lang=nb&tab=1'],
		['/new#section', '?q=%23value', '/new?q=%23value#section'],
		['/new?lang=nb#section', '?tab=1', '/new?lang=nb&tab=1#section'],
		['/new?', '?tab=1', '/new?tab=1'],
		['/new?lang=nb&', '?tab=1', '/new?lang=nb&tab=1'],
		['https://example.invalid/new?lang=nb#section', '?tab=1', 'https://example.invalid/new?lang=nb&tab=1#section'],
		['/new?lang=nb#section', '', '/new?lang=nb#section']
	])('fletter query inn i målet %s uten å flytte fragmentet', (to, query, expected) => {
		const { redirect, response } = createResponse();
		const route = redirectRoute({ fromPath: '/old', to, preserveContextPath: false });

		route(createRequest('/old', query), response);

		expect(redirect).toHaveBeenCalledWith(expected);
	});

	it.each([false, true])('legger stien foran målets query og fragment når preserveContextPath er %s', preserveContextPath => {
		const { redirect, response } = createResponse();
		const route = redirectRoute({
			fromPath: '/old/*',
			to: '/new?lang=nb#section',
			preserveContextPath
		});

		route(createRequest('/old/next', '?tab=1'), response);

		const expectedPath = preserveContextPath ? '/new/old/next' : '/new/next';
		expect(redirect).toHaveBeenCalledWith(`${expectedPath}?lang=nb&tab=1#section`);
	});

	it.each([
		['/', '/old/\\evil.invalid'],
		['/', '/old/\\redirect-base.invalid'],
		['?lang=nb#section', '/old/\\evil.invalid']
	])('avviser origin-bytte fra konfigurert mål %s og sti %s', (to, path) => {
		const { redirect, sendStatus, response } = createResponse();
		const route = redirectRoute({ fromPath: '/old/*', to, preserveContextPath: false });

		route(createRequest(path), response);

		expect(sendStatus).toHaveBeenCalledWith(400);
		expect(redirect).not.toHaveBeenCalled();
	});

	it.each([
		'http:',
		'http:/evil.invalid',
		'https:',
		'javascript:alert(1)',
		'//',
		'https://%'
	])('avviser ugyldig konfigurert redirectmål %s ved oppretting av ruten', to => {
		expect(() => redirectRoute({
			fromPath: '/old/*',
			to,
			preserveContextPath: false
		})).toThrow();
	});

	it.each([
		['https://trusted.invalid/base?lang=nb#section', 'https://trusted.invalid/base/Next%2FChild?lang=nb&q=a+b&q=%2B#section'],
		['//trusted.invalid/base?lang=nb#section', '//trusted.invalid/base/Next%2FChild?lang=nb&q=a+b&q=%2B#section'],
		['new/../next?lang=nb#section', 'new/../next/Next%2FChild?lang=nb&q=a+b&q=%2B#section']
	])('beholder betrodd mål %s uten å normalisere den ferdige URL-en', (to, expected) => {
		const { redirect, sendStatus, response } = createResponse();
		const route = redirectRoute({ fromPath: '/old/*', to, preserveContextPath: false });

		route(createRequest('/old/Next%2FChild', '?q=a+b&q=%2B'), response);

		expect(redirect).toHaveBeenCalledWith(expected);
		expect(sendStatus).not.toHaveBeenCalled();
	});
});

describe('redirectRoute med application context path', () => {
	async function requestRedirect(
		contextPath: string,
		requestPath: string,
		config: RedirectRouterConfig
	) {
		const app = express();
		const mountedConfig = { ...config, contextPath };
		app.get(routeUrl({ path: config.fromPath, contextPath }), redirectRoute(mountedConfig));
		const server = app.listen(0, '127.0.0.1');
		try {
			await once(server, 'listening');
			const address = server.address();
			if (!address || typeof address === 'string') {
				throw new Error('Testserveren mangler en TCP-port');
			}
			// Send stien uten nettleserens URL-normalisering, slik at rå backslash kan testes.
			return await new Promise<{ status: number; location: string | undefined }>((resolve, reject) => {
				const request = http.get({
					hostname: '127.0.0.1',
					port: address.port,
					path: requestPath
				}, response => {
					const status = response.statusCode;
					response.resume();
					response.on('error', reject);
					response.on('end', () => {
						if (status === undefined) {
							reject(new Error('Testserveren returnerte ingen HTTP-status'));
						} else {
							resolve({ status, location: response.headers.location });
						}
					});
				});
				request.on('error', reject);
				request.setTimeout(2000, () => request.destroy(new Error('Testforespørselen tok for lang tid')));
			});
		} finally {
			await new Promise<void>((resolve, reject) => {
				server.close(error => error ? reject(error) : resolve());
			});
		}
	}

	it.each([
		['/', '/old/next', '/new/next'],
		['/app', '/app/old/next', '/new/next'],
		['/app', '/app/old//Next', '/new/Next'],
		['/app', '/app/old///Next', '/new/Next'],
		['/app', '/APP/old/Next%2FChild', '/new/Next%2FChild'],
		['/app', '/APP/OLD/Next', '/new/Next'],
		['/nested/app', '/nested/app/old/next/deep', '/new/next/deep'],
		['/app', '/app/old/app/old/next', '/new/app/old/next'],
		['/app', '/app/old/next%2Fchild', '/new/next%2Fchild'],
		['/app', '/app/old/my%20page?next=%2Fa%3Fx%3D1%26y%3D2&q=a+b&q=%2B', '/new/my%20page?next=%2Fa%3Fx%3D1%26y%3D2&q=a+b&q=%2B']
	])('fjerner bare mountet wildcard-prefiks for %s ved %s', async (contextPath, requestPath, expectedLocation) => {
		const response = await requestRedirect(contextPath, requestPath, {
			fromPath: '/old/*',
			to: '/new',
			preserveContextPath: false
		});

		expect(response.status).toBe(302);
		expect(response.location).toBe(expectedLocation);
	});

	it('beholder hele forespørselsstien når preserveContextPath er true', async () => {
		const response = await requestRedirect('/app', '/app/old/next?tab=1', {
			fromPath: '/old/*',
			to: '/new?lang=nb#section',
			preserveContextPath: true
		});

		expect(response.status).toBe(302);
		expect(response.location).toBe('/new/app/old/next?lang=nb&tab=1#section');
	});

	it('beholder query og fragment for en eksakt mountet rute', async () => {
		const response = await requestRedirect('/app', '/app/old?q=%23section', {
			fromPath: '/old',
			to: '/new?lang=nb#section',
			preserveContextPath: false
		});

		expect(response.status).toBe(302);
		expect(response.location).toBe('/new?lang=nb&q=%23section#section');
	});

	it.each([
		['/', '?lang=nb', '/dir/file', '/dir/file?lang=nb'],
		['/', '#section', '/dir/file?tab=1', '/dir/file?tab=1#section'],
		['/', '?lang=nb#section', '/dir/my%20file?tab=1', '/dir/my%20file?lang=nb&tab=1#section'],
		['/app', '?lang=nb', '/APP/dir/file', '/dir/file?lang=nb']
	])('beholder rot-relativ sti for wildcard med context %s og mål %s', async (contextPath, to, requestPath, expected) => {
		const response = await requestRedirect(contextPath, requestPath, {
			fromPath: '/*',
			to,
			preserveContextPath: false
		});

		expect(response.status).toBe(302);
		expect(response.location).toBe(expected);
	});

	it('avviser rå backslash som ville gitt ekstern redirect fra roten', async () => {
		const response = await requestRedirect('/app', '/APP/old/\\evil.invalid', {
			fromPath: '/old/*',
			to: '/',
			preserveContextPath: false
		});

		expect(response.status).toBe(400);
		expect(response.location).toBeUndefined();
	});

	it('avviser origin-bytte fra root-wildcard med query-only mål', async () => {
		const response = await requestRedirect('/', '/\\evil.invalid', {
			fromPath: '/*',
			to: '?lang=nb',
			preserveContextPath: false
		});

		expect(response.status).toBe(400);
		expect(response.location).toBeUndefined();
	});

	it.each([
		['/', '/Next%2FChild?next=//evil.invalid&q=%2B'],
		['https://trusted.invalid/base', 'https://trusted.invalid/base/Next%2FChild?next=//evil.invalid&q=%2B']
	])('beholder konfigurert mål %s når queryen inneholder en ekstern URL', async (to, expected) => {
		const response = await requestRedirect('/app', '/APP/OLD/Next%2FChild?next=//evil.invalid&q=%2B', {
			fromPath: '/old/*',
			to,
			preserveContextPath: false
		});

		expect(response.status).toBe(302);
		expect(response.location).toBe(expected);
	});
});
