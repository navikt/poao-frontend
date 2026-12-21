import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { once } from 'node:events';
import { Server } from 'node:http';
import { injectDecoratorServerSide } from '@navikt/nav-dekoratoren-moduler/ssr/index.js';
import { FallbackStrategy, resolveBaseConfig } from '../config/base-config.js';
import { errorHandlerMiddleware } from '../middleware/error-handler-middleware.js';
import { CALL_ID, CONSUMER_ID } from '../middleware/tracingMiddleware.js';
import { logger } from '../utils/logger.js';
import { fallbackRoute } from './fallback-route.js';

vi.mock('@navikt/nav-dekoratoren-moduler/ssr/index.js', () => ({
    injectDecoratorServerSide: vi.fn()
}));

vi.mock('../utils/logger.js', () => ({
    logger: { error: vi.fn() }
}));

describe('lokal fallback med dekorator', () => {
    let server: Server;
    let origin: string;

    beforeAll(async () => {
        const app = express();
        app.use('/app', fallbackRoute({
            ...resolveBaseConfig(undefined),
            fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
        }, {
            env: 'dev',
            simple: false,
            chatbot: true,
            context: 'samarbeidspartner',
            simpleFooter: true,
            shareScreen: false,
            level: 'Level4',
            logoutWarning: true
        }));
        app.use(errorHandlerMiddleware());
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') {
            throw new Error('Testserveren mangler en TCP-port');
        }
        origin = `http://127.0.0.1:${address.port}`;
    });

    beforeEach(() => {
        vi.resetAllMocks();
    });

    afterAll(async () => {
        await new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    });

    it('videresender dekoratorfeil og avslutter forespørselen med et generisk 500-svar', async () => {
        // Arrange
        const error = new Error('sensitive-decorator-error');
        vi.mocked(injectDecoratorServerSide).mockRejectedValueOnce(error);

        // Act
        const response = await fetch(`${origin}/app/next`, {
            headers: { [CALL_ID]: 'test-call-id', [CONSUMER_ID]: 'test-consumer' },
            signal: AbortSignal.timeout(1000)
        });
        const body = await response.text();

        // Assert
        expect(response.status).toBe(500);
        expect(body).toBe('Internal Server Error');
        expect(logger.error).toHaveBeenCalledExactlyOnceWith({
            message: 'Unhandled request error',
            errorCode: undefined,
            callId: 'test-call-id',
            consumerId: 'test-consumer'
        });
    });

    it('serverer HTML når dekoratoren lykkes', async () => {
        // Arrange
        const html = '<html lang="nb">med dekorator</html>';
        vi.mocked(injectDecoratorServerSide).mockResolvedValueOnce(html);

        // Act
        const response = await fetch(`${origin}/app/next`, { signal: AbortSignal.timeout(1000) });
        const body = await response.text();

        // Assert
        expect(response.status).toBe(200);
        expect(body).toBe(html);
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('videresender dekoratørparametere ved henting fra lokal fil', async () => {
        // Arrange
        vi.mocked(injectDecoratorServerSide).mockResolvedValueOnce('<html lang="nb"></html>');

        // Act
        const response = await fetch(`${origin}/app/next`, { signal: AbortSignal.timeout(1000) });

        // Assert
        expect(response.status).toBe(200);
        expect(injectDecoratorServerSide).toHaveBeenCalledWith({
            env: 'dev',
            filePath: expect.stringContaining('index.html'),
            params: {
                simple: false,
                chatbot: true,
                context: 'samarbeidspartner',
                simpleFooter: true,
                shareScreen: false,
                level: 'Level4',
                logoutWarning: true
            }
        });
    });
});
