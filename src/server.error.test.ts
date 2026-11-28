import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Application } from 'express';
import { Server } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from './config/app-config-resolver.js';
import { FallbackStrategy, resolveBaseConfig } from './config/base-config.js';
import { resolveCorsConfig } from './config/cors-config.js';
import { resolveHeaderConfig } from './config/header-config.js';
import { logger } from './utils/logger.js';
import { CALL_ID, CONSUMER_ID } from './middleware/tracingMiddleware.js';

const state = vi.hoisted((): { app?: Application; serveFromPath: string } => ({ serveFromPath: '' }));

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

vi.mock('./utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    registerProcessLogging: vi.fn()
}));

vi.mock(import('./config/app-config-resolver.js'), () => ({
    createAppConfig: (): AppConfig => ({
        base: {
            ...resolveBaseConfig(undefined),
            port: 0,
            contextPath: '/app',
            serveFromPath: state.serveFromPath,
            enableFrontendEnv: true,
            fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
        },
        cors: resolveCorsConfig(undefined),
        header: resolveHeaderConfig(undefined),
        proxy: { proxies: [] },
        redirect: { redirects: [] }
    }),
    logAppConfig: vi.fn()
}));

vi.mock(import('./route/frontend-env-route.js'), () => ({
    frontendEnvRoute: () => () => {
        throw new Error('sensitive-upstream-body');
    }
}));

describe('serverens feilhandler', () => {
    let server: Server | undefined;
    let origin: string;
    const originalListeners = new Set(process.listeners('SIGTERM'));
    const originalMaxListeners = EventEmitter.defaultMaxListeners;
    const html = '<html lang="nb">lokal fil</html>';

    beforeAll(async () => {
        state.serveFromPath = await mkdtemp(join(tmpdir(), 'poao-frontend-errors-'));
        await writeFile(join(state.serveFromPath, 'index.html'), html);
        await import('./server.js');
        if (!state.app) {
            throw new Error('Serveren opprettet ingen Express-app');
        }
        const candidate = vi.mocked(state.app.listen).mock.results[0]?.value;
        if (!(candidate instanceof Server)) {
            throw new Error('Serveren startet ingen HTTP-server');
        }
        server = candidate;
        if (!server.listening) {
            await once(server, 'listening');
        }
        const address = server.address();
        if (!address || typeof address === 'string') {
            throw new Error('Testserveren mangler en TCP-port');
        }
        origin = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
        const runningServer = server;
        if (runningServer) {
            await new Promise<void>((resolve, reject) => {
                runningServer.close(error => error ? reject(error) : resolve());
            });
        }
        for (const listener of process.listeners('SIGTERM')) {
            if (!originalListeners.has(listener)) {
                process.removeListener('SIGTERM', listener);
            }
        }
        if (state.serveFromPath) {
            await rm(join(state.serveFromPath, 'index.html'), { force: true });
            await rmdir(state.serveFromPath);
        }
        EventEmitter.defaultMaxListeners = originalMaxListeners;
        vi.restoreAllMocks();
    });

    it('håndterer feil fra rutene med tracing og et generisk svar', async () => {
        const response = await fetch(`${origin}/app/env.js`, {
            headers: { [CALL_ID]: 'test-call-id', [CONSUMER_ID]: 'test-consumer' },
            signal: AbortSignal.timeout(1000)
        });

        expect(response.status).toBe(500);
        expect(await response.text()).toBe('Internal Server Error');
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
            callId: 'test-call-id',
            consumerId: 'test-consumer'
        }));
    });

    it.each(['/app/index.html', '/app/next'])('serverer fortsatt lokal HTML fra %s', async path => {
        const response = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(1000) });

        expect(response.status).toBe(200);
        expect(await response.text()).toBe(html);
    });

    it.each(['/app/index.html', '/app/next'])('beholder 416 for en ugyldig Range-forespørsel til %s', async path => {
        const response = await fetch(`${origin}${path}`, {
            headers: { Range: 'bytes=999999-' },
            signal: AbortSignal.timeout(1000)
        });

        expect(response.status).toBe(416);
        expect(response.headers.get('content-range')).toBe(`bytes */${Buffer.byteLength(html)}`);
        expect(await response.text()).toBe('Range Not Satisfiable');
    });
});
