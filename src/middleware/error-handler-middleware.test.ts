import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import express from 'express';
import { once } from 'node:events';
import { format } from 'node:util';
import { errorHandlerMiddleware, handleError } from './error-handler-middleware.js';
import { logger } from '../utils/logger.js';
import { CALL_ID, CONSUMER_ID } from './tracingMiddleware.js';

vi.mock('../utils/logger.js', () => ({
    logger: { error: vi.fn() }
}));

describe('handleError', () => {
    const request: Partial<Request> = {
        path: '/sensitive-path',
        headers: { [CALL_ID]: 'test-call-id', [CONSUMER_ID]: 'test-consumer' }
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('returnerer 500 og logger tracing uten stien eller feilmeldingen', () => {
        const error = Object.assign(new Error('sensitive-upstream-body'), { code: 403 });
        const sendStatus = vi.fn();
        const next = vi.fn();
        const response = { headersSent: false, sendStatus } as Partial<Response>;

        handleError(error, request as Request, response as Response, next);

        expect(sendStatus).toHaveBeenCalledWith(500);
        expect(next).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
            callId: 'test-call-id',
            consumerId: 'test-consumer',
            errorCode: 403
        }));
        expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('sensitive-path');
        expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(error.message);
    });

    it('videresender bare en sanitert feil når headers allerede er sendt', () => {
        const error = new Error('sensitive-upstream-body', { cause: new Error('sensitive-cause') });
        const sendStatus = vi.fn();
        const next = vi.fn();
        const response = { headersSent: true, sendStatus } as Partial<Response>;

        handleError(error, request as Request, response as Response, next);

        expect(next).toHaveBeenCalledOnce();
        const forwarded: unknown = next.mock.calls[0]?.[0];
        expect(forwarded).toBeInstanceOf(Error);
        expect(forwarded).not.toBe(error);
        expect(forwarded).toHaveProperty('message', 'Unhandled request error');
        expect(forwarded).not.toHaveProperty('cause');
        expect(sendStatus).not.toHaveBeenCalled();
    });

    it.each([
        { status: 400 },
        { status: 403 },
        { status: 404 },
        { status: 416 },
        { statusCode: 400 },
        { statusCode: 403 },
        { statusCode: 404 },
        { statusCode: 416 },
        { status: 400, statusCode: 404 }
    ])('beholder HTTP-klientstatusen %j med et generisk svar', metadata => {
        const error = Object.assign(new Error('sensitive-local-path'), metadata);
        const sendStatus = vi.fn();
        const next = vi.fn();
        const response = { headersSent: false, sendStatus } as Partial<Response>;

        handleError(error, request as Request, response as Response, next);

        expect(sendStatus).toHaveBeenCalledWith('status' in metadata ? metadata.status : metadata.statusCode);
        expect(next).not.toHaveBeenCalled();
        expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(error.message);
    });

    it.each([
        { status: 399 },
        { status: 500 },
        { status: 503 },
        { status: 600 },
        { status: 416.5 },
        { status: '416' },
        { status: NaN },
        { status: Infinity },
        { statusCode: 503 },
        { statusCode: '416' },
        { status: 500, statusCode: 404 }
    ])('returnerer 500 for ugyldig status eller serverstatus %j', metadata => {
        const sendStatus = vi.fn();
        const next = vi.fn();
        const response = { headersSent: false, sendStatus } as Partial<Response>;

        handleError(metadata, request as Request, response as Response, next);

        expect(sendStatus).toHaveBeenCalledWith(500);
        expect(next).not.toHaveBeenCalled();
    });

    it('hindrer at Express logger upstream-detaljer etter sendte headers i produksjon', async () => {
        const app = express();
        app.set('env', 'production');
        app.get('/stream', (_req, res, next) => {
            res.write('partial response');
            next(new Error('sensitive-upstream-body', { cause: new Error('sensitive-cause') }));
        });
        app.use(errorHandlerMiddleware());
        const consoleError = vi.spyOn(console, 'error');
        const loggedError = new Promise<string>(resolve => {
            consoleError.mockImplementation((...args: unknown[]) => resolve(format(...args)));
        });
        const server = app.listen(0, '127.0.0.1');
        try {
            await once(server, 'listening');
            const address = server.address();
            if (!address || typeof address === 'string') {
                throw new Error('Testserveren mangler en TCP-port');
            }

            await expect(fetch(`http://127.0.0.1:${address.port}/stream`, {
                signal: AbortSignal.timeout(1000)
            }).then(response => response.text())).rejects.toThrow();

            const output = await loggedError;
            expect(output).toContain('Unhandled request error');
            expect(output).not.toContain('sensitive-upstream-body');
            expect(output).not.toContain('sensitive-cause');
        } finally {
            consoleError.mockRestore();
            await new Promise<void>((resolve, reject) => {
                server.close(error => error ? reject(error) : resolve());
            });
        }
    });
});
