import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application } from 'express';
import { EventEmitter, once } from 'node:events';
import { Server } from 'node:http';
import {
    createAppConfig,
    type AppConfig
} from './config/app-config-resolver.js';
import { LoginProviderType, OboProviderType } from './config/auth-config.js';
import { FallbackStrategy, resolveBaseConfig } from './config/base-config.js';
import { resolveCorsConfig } from './config/cors-config.js';
import { resolveHeaderConfig } from './config/header-config.js';
import { oboMiddleware } from './middleware/obo-middleware.js';
import { createTokenStore, type OboTokenStore } from './utils/auth/tokenStore/token-store.js';
import { logger } from './utils/logger.js';

const state = vi.hoisted((): {
    app?: Application;
} => ({}));

vi.mock('express', async importOriginal => {
    const actual = await importOriginal<{ default: typeof import('express') }>();
    const createApp = () => {
        const app = actual.default();
        vi.spyOn(app, 'listen');
        state.app = app;
        return app;
    };
    return { ...actual, default: Object.assign(createApp, actual.default) };
});

vi.mock(import('./config/app-config-resolver.js'), () => ({
    createAppConfig: vi.fn(),
    logAppConfig: vi.fn()
}));

vi.mock(import('./middleware/obo-middleware.js'), () => ({
    oboMiddleware: vi.fn()
}));

vi.mock(import('./utils/auth/tokenStore/token-store.js'), () => ({
    createTokenStore: vi.fn()
}));

vi.mock('./utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    registerProcessLogging: vi.fn()
}));

describe('serverens oppstart', () => {
    const originalExitCode = process.exitCode;
    const originalMaxListeners = EventEmitter.defaultMaxListeners;
    let originalListeners: Set<ReturnType<typeof process.listeners>[number]>;
    const tokenStore: OboTokenStore = {
        getUserOboToken: vi.fn().mockResolvedValue(undefined),
        setUserOboToken: vi.fn().mockResolvedValue(undefined),
        deleteUserOboToken: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        cacheType: 'in-memory'
    };

    function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
        return {
            base: {
                ...resolveBaseConfig(undefined),
                port: 0,
                contextPath: '/app',
                fallbackStrategy: FallbackStrategy.NONE
            },
            cors: resolveCorsConfig(undefined),
            header: resolveHeaderConfig(undefined),
            proxy: { proxies: [] },
            redirect: { redirects: [] },
            ...overrides
        };
    }

    function authenticatedConfig(): AppConfig {
        return createConfig({
            auth: {
                loginProviderType: LoginProviderType.AZURE_AD,
                oboProviderType: OboProviderType.AZURE_AD
            },
            proxy: {
                proxies: [{
                    fromPath: '/api',
                    toUrl: 'https://example.invalid',
                    preserveFromPath: false,
                    toApp: { cluster: 'dev-gcp', namespace: 'test', name: 'test-app' }
                }]
            }
        });
    }

    async function startServer() {
        await import('./server.js');
        await new Promise<void>(resolve => setImmediate(resolve));
    }

    function serverInstance(): Server {
        const server = state.app && vi.mocked(state.app.listen).mock.results[0]?.value;
        if (!(server instanceof Server)) {
            throw new Error('Testserveren startet ikke');
        }
        return server;
    }

    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        state.app = undefined;
        process.exitCode = originalExitCode;
        originalListeners = new Set(process.listeners('SIGTERM'));
        vi.mocked(createAppConfig).mockReset().mockImplementation(() => createConfig());
        vi.mocked(createTokenStore).mockReset().mockReturnValue(tokenStore);
        vi.mocked(tokenStore.close).mockReset().mockResolvedValue(undefined);
        vi.mocked(oboMiddleware).mockReset().mockReturnValue(async (_req, _res, next) => next());
        vi.mocked(logger.info).mockReset();
    });

    afterEach(async () => {
        const server = state.app && vi.mocked(state.app.listen).mock.results[0]?.value;
        if (server instanceof Server && server.listening) {
            await new Promise<void>((resolve, reject) => {
                server.close(error => error ? reject(error) : resolve());
            });
        }
        for (const listener of process.listeners('SIGTERM')) {
            if (!originalListeners.has(listener)) {
                process.removeListener('SIGTERM', listener);
            }
        }
        process.exitCode = originalExitCode;
        EventEmitter.defaultMaxListeners = originalMaxListeners;
        vi.restoreAllMocks();
    });

    it('starter med credentials false og sender maxAge 0 i pre-flight-svaret', async () => {
        vi.mocked(createAppConfig).mockImplementation(() => createConfig({
            cors: resolveCorsConfig({ origin: 'https://example.invalid', credentials: false, maxAge: 0 })
        }));

        await startServer();
        const server = serverInstance();
        const address = server.address();
        if (!address || typeof address === 'string') {
            throw new Error('Testserveren mangler en TCP-port');
        }
        const response = await fetch(`http://127.0.0.1:${address.port}/app/resource`, {
            method: 'OPTIONS',
            headers: {
                Origin: 'https://example.invalid',
                'Access-Control-Request-Method': 'GET'
            },
            signal: AbortSignal.timeout(1000)
        });

        expect(response.status).toBe(204);
        expect(response.headers.get('access-control-allow-origin')).toBe('https://example.invalid');
        expect(response.headers.get('access-control-allow-credentials')).toBeNull();
        expect(response.headers.get('access-control-max-age')).toBe('0');
        expect(process.exitCode).toBe(originalExitCode);
    });

    it('setter exit-kode 1 når konfigurasjonen feiler før serveren starter', async () => {
        vi.mocked(createAppConfig).mockImplementation(() => {
            throw new Error('Invalid startup configuration');
        });

        await startServer();

        expect(process.exitCode).toBe(1);
        expect(state.app?.listen).not.toHaveBeenCalled();
        expect(tokenStore.close).not.toHaveBeenCalled();
    });

    it('holder tokenlageret åpent etter vellykket oppstart', async () => {
        vi.mocked(createAppConfig).mockReturnValue(authenticatedConfig());

        await startServer();

        expect(serverInstance().listening).toBe(true);
        expect(createTokenStore).toHaveBeenCalledOnce();
        expect(tokenStore.close).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith('Server started successfully');
        expect(process.exitCode).toBe(originalExitCode);
    });

    it('registrerer HTTP-nedstenging før serveren melder at den har startet', async () => {
        vi.mocked(createAppConfig).mockReturnValue(authenticatedConfig());
        let shutdownListenersAtStartup = 0;
        vi.mocked(logger.info).mockImplementation((message: unknown) => {
            if (message === 'Server started successfully') {
                shutdownListenersAtStartup = process.listeners('SIGTERM')
                    .filter(listener => !originalListeners.has(listener)).length;
            }
            return logger;
        });

        await startServer();

        expect(shutdownListenersAtStartup).toBe(2);
    });

    it('lukker token-lageret når ruteregistrering feiler under oppstart', async () => {
        vi.mocked(createAppConfig).mockReturnValue(authenticatedConfig());
        vi.mocked(oboMiddleware).mockImplementation(() => {
            throw new Error('Route initialization failed');
        });

        await startServer();

        expect(process.exitCode).toBe(1);
        expect(tokenStore.close).toHaveBeenCalledOnce();
        expect(state.app?.listen).not.toHaveBeenCalled();
    });

    it('håndterer opptatt port som oppstartsfeil og lukker token-lageret', async () => {
        const blocker = new Server();
        blocker.listen(0);
        try {
            await once(blocker, 'listening');
            const address = blocker.address();
            if (!address || typeof address === 'string') {
                throw new Error('Testserveren mangler en TCP-port');
            }
            const config = authenticatedConfig();
            config.base.port = address.port;
            vi.mocked(createAppConfig).mockReturnValue(config);

            await startServer();

            expect(logger.error).toHaveBeenCalledWith(
                'Failed to start server:',
                expect.objectContaining({ code: 'EADDRINUSE' })
            );
            expect(logger.info).not.toHaveBeenCalledWith('Server started successfully');
            expect(process.exitCode).toBe(1);
            expect(tokenStore.close).toHaveBeenCalledOnce();
        } finally {
            await new Promise<void>((resolve, reject) => {
                blocker.close(error => error ? reject(error) : resolve());
            });
        }
    });

    it('logger en avvist close-promise uten å miste exit-kode 1', async () => {
        vi.mocked(createAppConfig).mockReturnValue(authenticatedConfig());
        vi.mocked(oboMiddleware).mockImplementation(() => {
            throw new Error('Route initialization failed');
        });
        vi.mocked(tokenStore.close).mockRejectedValueOnce(new Error('sensitive-cleanup-details'));

        await startServer();

        expect(process.exitCode).toBe(1);
        expect(logger.error).toHaveBeenCalledWith('Failed to close token store after startup failure');
        expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('sensitive-cleanup-details');
    });
});
