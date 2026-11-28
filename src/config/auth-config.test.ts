import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import { LoginProviderType, OboProviderType, resolveAuthConfig } from './auth-config.js';
import { createAppConfig } from './app-config-resolver.js';
import { logger } from '../utils/logger.js';

vi.mock('../utils/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	registerProcessLogging: vi.fn(),
	normalizePathParams: (path: string) => path
}));

const expectedError = 'Invalid auth configuration: loginProvider must be ID_PORTEN or AZURE_AD';
const validProviders = [
	{ loginProvider: LoginProviderType.ID_PORTEN, oboProvider: OboProviderType.TOKEN_X },
	{ loginProvider: LoginProviderType.AZURE_AD, oboProvider: OboProviderType.AZURE_AD }
];

describe('validering av auth-konfigurasjon', () => {
	const servers: Server[] = [];
	let signalListeners: Set<ReturnType<typeof process.listeners>[number]>;
	let defaultMaxListeners: number;

	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();
		vi.stubEnv('POAO_TEST_LOGIN_PROVIDER', '');
		signalListeners = new Set(process.listeners('SIGTERM'));
		defaultMaxListeners = EventEmitter.defaultMaxListeners;
	});

	afterEach(async () => {
		await Promise.all(servers.splice(0).map(async server => {
			if (!server.listening) {
				await once(server, 'listening');
			}
			await new Promise<void>((resolve, reject) => {
				server.close(error => error ? reject(error) : resolve());
				server.closeAllConnections();
			});
		}));
		for (const listener of process.listeners('SIGTERM')) {
			if (!signalListeners.has(listener)) {
				process.removeListener('SIGTERM', listener);
			}
		}
		EventEmitter.defaultMaxListeners = defaultMaxListeners;
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	function configure(auth: unknown) {
		vi.stubEnv('JSON_CONFIG', JSON.stringify({
			port: 0,
			auth,
			proxies: [{
				fromPath: '/api',
				toUrl: 'http://backend',
				toApp: { name: 'backend', namespace: 'test', cluster: 'dev-gcp' }
			}]
		}));
	}

	it('beholder oppførselen når auth er utelatt', () => {
		configure(undefined);

		expect(resolveAuthConfig(undefined)).toBeUndefined();
		expect(createAppConfig().auth).toBeUndefined();
	});

	it.each(validProviders)('beholder riktig OBO-leverandør for $loginProvider', ({ loginProvider, oboProvider }) => {
		configure({ loginProvider });

		expect(createAppConfig().auth).toEqual({
			loginProviderType: loginProvider,
			oboProviderType: oboProvider,
			valkeyConfig: undefined
		});
	});

	it.each([
		'AZURE_AD_TYPO',
		'TOKEN_X',
		'azure_ad',
		'',
		'   ',
		null,
		false,
		0,
		[],
		{},
		'{{POAO_TEST_LOGIN_PROVIDER}}'
	].map(loginProvider => ({ loginProvider })))('avviser ugyldig loginProvider: %j', auth => {
		configure(auth);

		expect(() => createAppConfig()).toThrow(expectedError);
	});

	it.each([
		{},
		{ tokenCacheConfig: { valkeyInstanceName: 'test' } }
	])('avviser oppgitt auth uten loginProvider: %j', auth => {
		configure(auth);

		expect(() => createAppConfig()).toThrow(expectedError);
	});

	it.each([null, false, 'AZURE_AD', []].map(auth => ({ auth })))('avviser ugyldig auth-verdi: %j', ({ auth }) => {
		configure(auth);

		expect(() => createAppConfig()).toThrow(expectedError);
	});

	it.each(validProviders)('støtter loginProvider fra miljøvariabel for $loginProvider', ({ loginProvider }) => {
		vi.stubEnv('POAO_TEST_LOGIN_PROVIDER', loginProvider);
		configure({ loginProvider: '{{POAO_TEST_LOGIN_PROVIDER}}' });

		expect(createAppConfig().auth?.loginProviderType).toBe(loginProvider);
	});

	it('avviser en ugyldig loginProvider fra miljøvariabel', () => {
		vi.stubEnv('POAO_TEST_LOGIN_PROVIDER', 'AZURE_AD_TYPO');
		configure({ loginProvider: '{{POAO_TEST_LOGIN_PROVIDER}}' });

		expect(() => createAppConfig()).toThrow(expectedError);
	});

	it('tar ikke med den ugyldige verdien i feilmeldinger eller logger', () => {
		const invalidValue = 'invalid-provider-value';
		configure({ loginProvider: invalidValue });

		expect(() => createAppConfig()).toThrow(new Error(expectedError));
		expect(logger.warn).not.toHaveBeenCalled();
		expect(logger.error).not.toHaveBeenCalled();
	});

	it.each([
		{ loginProvider: 'AZURE_AD_TYPO' },
		{ loginProvider: '' },
		{}
	])('stopper oppstart i stedet for å registrere proxyer uten auth: %j', async auth => {
		configure(auth);
		const listen = vi.spyOn(express.application, 'listen');

		// Importen kjører den faktiske oppstarten. Registrer eventuelle servere for opprydding også ved testfeil.
		await import('../server.js');
		for (const result of listen.mock.results) {
			if (result.type === 'return') {
				servers.push(result.value);
			}
		}

		expect(listen).not.toHaveBeenCalled();
		expect(logger.error).toHaveBeenCalledWith(
			'Failed to start server:',
			expect.objectContaining({ message: expectedError })
		);
	});
});
