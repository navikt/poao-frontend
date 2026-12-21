import { describe, it, expect, vi, beforeEach, Mock } from 'vitest';
import { Request, Response } from 'express';
import { gcsRoute } from './gcs-route.js';
import { FallbackStrategy } from '../config/base-config.js';
import { JsonConfig } from '../config/app-config-resolver.js';
import express from 'express';
import http from 'node:http';
import { once } from 'node:events';
import { setModiaContext } from '../utils/modiacontextholder/setModiaContext.js';
import { errorHandlerMiddleware } from '../middleware/error-handler-middleware.js';
import { logger } from '../utils/logger.js';
import { JSDOM } from 'jsdom';

// Use vi.hoisted to properly hoist mock variables
const { mockCacheGet, mockCacheSet, mockBucket } = vi.hoisted(() => {
    const mockFileDownload = vi.fn();
    const mockBucketObj = {
        file: vi.fn((_path: string) => ({
            download: mockFileDownload
        })),
        _mockFileDownload: mockFileDownload
    };

    return {
        mockCacheGet: vi.fn(),
        mockCacheSet: vi.fn(),
        mockBucket: mockBucketObj
    };
});

vi.mock('node-cache', () => {
    return {
        default: class {
            get = mockCacheGet;
            set = mockCacheSet;
        }
    };
});

// Mock dependencies
vi.mock('@google-cloud/storage', () => {
    return {
        Storage: class {
            // noinspection JSUnusedGlobalSymbols
            bucket(_bucketName: string) {
                return mockBucket;
            }
        }
    };
});

const { mockInjectDecoratorServerSideDocument } = vi.hoisted(() => {
    return {
        mockInjectDecoratorServerSideDocument: vi.fn(({ document }: { document: Document }) => {
            document.body.insertAdjacentHTML('beforeend', '<div>mocked-with-dekorator</div>');
            return Promise.resolve(document);
        })
    };
});

vi.mock('@navikt/nav-dekoratoren-moduler/ssr/index.js', () => {
    return {
        injectDecoratorServerSideDocument: mockInjectDecoratorServerSideDocument
    };
});

vi.mock('../utils/logger.js', () => ({
    logger: {
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
        info: vi.fn()
    }
}));

vi.mock('../utils/modiacontextholder/setModiaContext.js', () => ({
    setModiaContext: vi.fn()
}));

describe('gcsRoute', () => {
    let mockRes: Partial<Response>;
    let sendSpy: Mock;
    let sendStatusSpy: Mock;
    let redirectSpy: Mock;
    let setHeaderSpy: Mock;
    let contentTypeSpy: Mock;

    const baseConfig = {
        bucketName: 'test-bucket',
        contextPath: '/app',
        fallbackStrategy: FallbackStrategy.NONE,
        enableModiaContextUpdater: undefined as any
    };

    // Factory function to create immutable mock request objects
    const createMockRequest = (pathOrConfig: string | Partial<Request>): Request => {
        if (typeof pathOrConfig === 'string') {
            return {
                method: 'GET',
                path: pathOrConfig,
                headers: {}
            } as Request;
        }
        return {
            method: 'GET',
            path: '/index.html',
            headers: {},
            ...pathOrConfig
        } as Request;
    };

    const fileNotFoundError = () => Object.assign(new Error('File not found'), { code: 404 });

    // Helper to mock file download success
    const mockFileSuccess = (content: Buffer) => {
        mockBucket._mockFileDownload.mockImplementation((callback: Function) => {
            setImmediate(() => callback(null, content));
        });
    };

    // Helper to mock file download error
    const mockFileError = (error: Error = fileNotFoundError()) => {
        mockBucket._mockFileDownload.mockImplementation((callback: Function) => {
            setImmediate(() => callback(error));
        });
    };

    beforeEach(() => {
        vi.clearAllMocks();

        // Reset cache mocks - ensure cache always returns undefined (no cached content)
        mockCacheGet.mockReturnValue(undefined);
        mockCacheSet.mockReturnValue(true);

        // Reset mock file download function
        mockBucket._mockFileDownload.mockClear();
        mockBucket.file.mockClear();
        mockBucket.file.mockImplementation((_path: string) => ({
            download: mockBucket._mockFileDownload
        }));

        // Setup mock response
        sendSpy = vi.fn();
        sendStatusSpy = vi.fn();
        redirectSpy = vi.fn();
        setHeaderSpy = vi.fn();
        contentTypeSpy = vi.fn();

        mockRes = {
            send: sendSpy,
            sendStatus: sendStatusSpy,
            redirect: redirectSpy,
            setHeader: setHeaderSpy,
            contentType: contentTypeSpy
        };
    });

    describe('Modia-redirect fra en mountet Express-rute', () => {
        const testFnr = '12345678901';
        const modiaConfig = { url: 'https://modia.invalid', scope: 'test-scope' };

        async function requestMountedRoute(contextPath: string, requestPath: string) {
            const app = express();
            app.use(contextPath, gcsRoute({
                ...baseConfig,
                contextPath,
                fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML,
                enableModiaContextUpdater: modiaConfig
            }, undefined));
            const server = app.listen(0, '127.0.0.1');
            try {
                await once(server, 'listening');
                const address = server.address();
                if (!address || typeof address === 'string') {
                    throw new Error('Testserveren mangler en TCP-port');
                }
                const response = await fetch(`http://127.0.0.1:${address.port}${requestPath}`, {
                    redirect: 'manual',
                    signal: AbortSignal.timeout(2000)
                });
                await response.text();
                return response;
            } finally {
                await new Promise<void>((resolve, reject) => {
                    server.close(error => error ? reject(error) : resolve());
                });
            }
        }

        beforeEach(() => {
            vi.mocked(setModiaContext).mockReset().mockResolvedValue(undefined);
            mockBucket._mockFileDownload.mockReset();
            mockFileError();
        });

        it.each([
            ['/', `/${testFnr}/next?tab=1`, '/next?tab=1'],
            ['/app', `/app/${testFnr}/next?tab=1`, '/app/next?tab=1'],
            ['/nested/app', `/nested/app/${testFnr}?tab=1`, '/nested/app/?tab=1'],
            ['/app', `/app/${testFnr}/next%20page?next=%2Fa%3Fx%3D1%26y%3D2&q=a+b&q=%23section`, '/app/next%20page?next=%2Fa%3Fx%3D1%26y%3D2&q=a+b&q=%23section']
        ])('beholder mount og query for %s ved %s', async (contextPath, requestPath, expectedLocation) => {
            const response = await requestMountedRoute(contextPath, requestPath);

            expect(response.status).toBe(302);
            expect(response.headers.get('location')).toBe(expectedLocation);
            expect(setModiaContext).toHaveBeenCalledTimes(1);
            expect(setModiaContext).toHaveBeenCalledWith(expect.anything(), testFnr, modiaConfig);
        });

        it.each([
            ['/', `/${testFnr}//example.invalid/landing`],
            ['/app', `/app/${testFnr}//example.invalid/landing`],
            ['/', `/${testFnr}/%2fexample.invalid/landing`],
            ['/', `/${testFnr}/%5cexample.invalid/landing`]
        ])('avviser utrygg redirect før kontekstoppdatering ved %s og %s', async (contextPath, requestPath) => {
            const response = await requestMountedRoute(contextPath, requestPath);

            expect(response.status).toBe(400);
            expect(response.headers.get('location')).toBeNull();
            expect(setModiaContext).not.toHaveBeenCalled();
        });

        it('lar et ugyldig FNR-segment følge vanlig index-fallback', async () => {
            mockBucket._mockFileDownload.mockImplementationOnce((callback: (error: Error) => void) => {
                callback(fileNotFoundError());
            }).mockImplementationOnce((callback: (error: null, content: Buffer) => void) => {
                callback(null, Buffer.from('<html lang="nb">index</html>'));
            });

            const response = await requestMountedRoute('/app', '/app/1234567890x/next');

            expect(response.status).toBe(200);
            expect(response.headers.get('location')).toBeNull();
            expect(setModiaContext).not.toHaveBeenCalled();
        });

        it('videresender feilstatus uten redirect når kontekstoppdateringen feiler', async () => {
            vi.mocked(setModiaContext).mockResolvedValue({ status: 502 });

            const response = await requestMountedRoute('/app', `/app/${testFnr}/next`);

            expect(response.status).toBe(502);
            expect(response.headers.get('location')).toBeNull();
        });
    });

    describe('GCS-feil gjennom Express-feilhandleren', () => {
        async function requestGcs(path: string, fallbackStrategy: FallbackStrategy) {
            const app = express();
            app.use('/app', gcsRoute({ ...baseConfig, fallbackStrategy }, undefined));
            app.use(errorHandlerMiddleware());
            const server = app.listen(0, '127.0.0.1');
            try {
                await once(server, 'listening');
                const address = server.address();
                if (!address || typeof address === 'string') {
                    throw new Error('Testserveren mangler en TCP-port');
                }
                const response = await fetch(`http://127.0.0.1:${address.port}/app${path}`, {
                    redirect: 'manual',
                    signal: AbortSignal.timeout(1000)
                });
                return {
                    status: response.status,
                    body: await response.text(),
                    location: response.headers.get('location')
                };
            } finally {
                await new Promise<void>((resolve, reject) => {
                    server.close(error => error ? reject(error) : resolve());
                });
            }
        }

        beforeEach(() => {
            mockBucket._mockFileDownload.mockReset();
        });

        it.each([
            [403, FallbackStrategy.NONE],
            [503, FallbackStrategy.NONE],
            ['ECONNRESET', FallbackStrategy.NONE],
            [403, FallbackStrategy.REDIRECT_TO_ROOT],
            [503, FallbackStrategy.REDIRECT_TO_ROOT],
            ['ECONNRESET', FallbackStrategy.REDIRECT_TO_ROOT],
            [403, FallbackStrategy.SERVE_INDEX_HTML],
            [503, FallbackStrategy.SERVE_INDEX_HTML],
            ['ECONNRESET', FallbackStrategy.SERVE_INDEX_HTML]
        ])('returnerer 500 for GCS-feil %s med fallback %s', async (code, fallbackStrategy) => {
            mockFileError(Object.assign(new Error('sensitive-upstream-body'), { code, status: code, statusCode: code }));

            const result = await requestGcs('/route', fallbackStrategy);

            expect(result.status).toBe(500);
            expect(result.body).toBe('Internal Server Error');
            expect(result.location).toBeNull();
            expect(mockBucket.file).toHaveBeenCalledTimes(1);
            expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
                errorCode: typeof code === 'number' ? code : undefined
            }));
        });

        it('behandler ikke feilmeldingen File not found som et bekreftet 404-svar', async () => {
            mockFileError(new Error('File not found'));

            const result = await requestGcs('/main.js', FallbackStrategy.SERVE_INDEX_HTML);

            expect(result.status).toBe(500);
            expect(result.body).toBe('Internal Server Error');
        });

        it.each([403, 503])('returnerer 500 når index-fallback feiler med GCS-status %s', async code => {
            mockBucket._mockFileDownload
                .mockImplementationOnce((callback: (error: Error) => void) => callback(fileNotFoundError()))
                .mockImplementationOnce((callback: (error: Error) => void) => {
                    callback(Object.assign(new Error('sensitive-upstream-body'), { code, status: code, statusCode: code }));
                });

            const result = await requestGcs('/route', FallbackStrategy.SERVE_INDEX_HTML);

            expect(result.status).toBe(500);
            expect(result.body).toBe('Internal Server Error');
            expect(mockBucket.file).toHaveBeenCalledTimes(2);
        });

        it('returnerer fortsatt 404 for en manglende statisk fil', async () => {
            mockFileError();

            const result = await requestGcs('/main.js', FallbackStrategy.SERVE_INDEX_HTML);

            expect(result.status).toBe(404);
            expect(mockBucket.file).toHaveBeenCalledTimes(1);
        });

        it('serverer fortsatt index når bare den forespurte SPA-stien mangler', async () => {
            const html = '<html lang="nb">index</html>';
            mockBucket._mockFileDownload
                .mockImplementationOnce((callback: (error: Error) => void) => callback(fileNotFoundError()))
                .mockImplementationOnce((callback: (error: null, content: Buffer) => void) => {
                    callback(null, Buffer.from(html));
                });

            const result = await requestGcs('/route', FallbackStrategy.SERVE_INDEX_HTML);

            expect(result.status).toBe(200);
            expect(result.body).toBe(html);
            expect(mockBucket.file).toHaveBeenCalledTimes(2);
        });

        it('returnerer 404 når også index mangler', async () => {
            mockFileError();

            const result = await requestGcs('/route', FallbackStrategy.SERVE_INDEX_HTML);

            expect(result.status).toBe(404);
            expect(mockBucket.file).toHaveBeenCalledTimes(2);
        });
    });

    describe('GCS-oppslag fra en mountet Express-rute', () => {
        async function requestGcs(
            requestPath: string,
            overrides: Partial<Parameters<typeof gcsRoute>[0]> = {}
        ) {
            const config = { ...baseConfig, ...overrides };
            const app = express();
            app.use(config.contextPath, gcsRoute(config, undefined));
            const server = app.listen(0, '127.0.0.1');
            try {
                await once(server, 'listening');
                const address = server.address();
                if (!address || typeof address === 'string') {
                    throw new Error('Testserveren mangler en TCP-port');
                }
                return await new Promise<http.IncomingMessage>((resolve, reject) => {
                    const request = http.get({
                        hostname: '127.0.0.1',
                        port: address.port,
                        path: requestPath
                    }, response => {
                        response.resume();
                        response.on('end', () => resolve(response));
                        response.on('error', reject);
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

        beforeEach(() => {
            mockBucket._mockFileDownload.mockReset();
            mockFileSuccess(Buffer.from('asset'));
        });

        it.each([
            ['/app', '/app/app/nested.js', 'app/nested.js'],
            ['/app', '/app/application/nested.js', 'application/nested.js'],
            ['/nested/app', '/nested/app/nested/app/main.js', 'nested/app/main.js'],
            ['/app', '/APP/app/main.js', 'app/main.js'],
            ['/app', '/app/index.html?version=1', 'index.html'],
            ['/app', '/app', 'index.html'],
            ['/app', '/app/', 'index.html'],
            ['/', '/', 'index.html']
        ])('fjerner mount-prefikset én gang for %s ved %s', async (contextPath, requestPath, expectedKey) => {
            const response = await requestGcs(requestPath, { contextPath });

            expect(response.statusCode).toBe(200);
            expect(mockBucket.file).toHaveBeenCalledWith(expectedKey);
        });

        it.each([
            ['/app/my%20file.js', 'my file.js'],
            ['/app/bl%C3%A5.js', 'blå.js'],
            ['/app/my%3Ffile.js', 'my?file.js'],
            ['/app/my%23file.js', 'my#file.js'],
            ['/app/my%25file.js', 'my%file.js'],
            ['/app/my%2520file.js', 'my%20file.js'],
            ['/app/my%2efile.js', 'my.file.js']
        ])('dekoder filnavnet én gang ved %s', async (requestPath, expectedKey) => {
            const response = await requestGcs(requestPath);

            expect(response.statusCode).toBe(200);
            expect(mockBucket.file).toHaveBeenCalledWith(expectedKey);
            expect(response.headers['content-type']).toContain('javascript');
        });

        it('beholder bucket-prefikset foran den dekodede mount-relative stien', async () => {
            const response = await requestGcs('/app/app/my%20file.js', { bucketContextPath: 'build' });

            expect(response.statusCode).toBe(200);
            expect(mockBucket.file).toHaveBeenCalledWith('build/app/my file.js');
        });

        it.each([
            '/app/../secret.json',
            '/app/%2e%2e/secret.json',
            '/app/%ZZ',
            '/app/%C3%28',
            '/app/dir%2Fsecret.js',
            '/app/dir%2fsecret.js',
            '/app/dir%5Csecret.js',
            '/app/..%2fsecret.json',
            '/app/..%5csecret.json',
            '/app/\\secret.json'
        ])('avviser ugyldig sti før GCS-oppslag ved %s', async requestPath => {
            const response = await requestGcs(requestPath, { bucketContextPath: 'build' });

            expect(response.statusCode).toBe(400);
            expect(mockBucket.file).not.toHaveBeenCalled();
        });

        it('bruker samme cache-nøkkel for ulik URL-koding av samme filnavn', async () => {
            const cache = new Map<string, Buffer>();
            mockCacheGet.mockImplementation((key: string) => cache.get(key));
            mockCacheSet.mockImplementation((key: string, content: Buffer) => {
                cache.set(key, content);
                return true;
            });

            const firstResponse = await requestGcs('/app/my%20file.js');
            const secondResponse = await requestGcs('/app/%6dy%20file.js');

            expect(firstResponse.statusCode).toBe(200);
            expect(secondResponse.statusCode).toBe(200);
            expect(mockBucket.file).toHaveBeenCalledTimes(1);
            expect(mockBucket.file).toHaveBeenCalledWith('my file.js');
        });

        it('returnerer 404 for en manglende JavaScript-fil med kodet spørsmålstegn', async () => {
            mockFileError();

            const response = await requestGcs('/app/my%3Ffile.js', {
                fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
            });

            expect(response.statusCode).toBe(404);
            expect(mockBucket.file).toHaveBeenCalledTimes(1);
            expect(mockBucket.file).toHaveBeenCalledWith('my?file.js');
        });

        it.each(['json', 'html', 'js'])('beholder index-fallback for stien %s uten filendelse', async path => {
            mockBucket._mockFileDownload
                .mockImplementationOnce((callback: (error: Error) => void) => callback(fileNotFoundError()))
                .mockImplementationOnce((callback: (error: null, content: Buffer) => void) => {
                    callback(null, Buffer.from('<html lang="nb">index</html>'));
                });

            const response = await requestGcs(`/app/${path}`, {
                fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
            });

            expect(response.statusCode).toBe(200);
            expect(mockBucket.file).toHaveBeenCalledTimes(2);
            expect(mockBucket.file).toHaveBeenCalledWith('index.html');
        });
    });

    describe('Existing Features - Regression Tests', () => {
        describe('HTTP Method Handling', () => {
            it('should reject non-GET requests with 405', async () => {
                const mockReq = createMockRequest({ method: 'POST', path: '/index.html' });
                const route = gcsRoute(baseConfig, undefined);

                await route(mockReq, mockRes as Response);

                expect(sendStatusSpy).toHaveBeenCalledWith(405);
                expect(mockBucket.file).not.toHaveBeenCalled();
            });

            it('should allow GET requests', async () => {
                const mockReq = createMockRequest('/index.html');
                mockFileSuccess(Buffer.from('test content'));

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);
                expect(mockBucket.file).toHaveBeenCalled();
            });
        });

        describe('File Serving', () => {
            it('should serve existing files from bucket', async () => {
                const mockReq = createMockRequest('/index.html');
                const fileContent = Buffer.from('test content');
                mockFileSuccess(fileContent);

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                expect(contentTypeSpy).toHaveBeenCalled();
                expect(sendSpy).toHaveBeenCalledWith(fileContent);
            });

            it('should serve static files with cache headers', async () => {
                const mockReq = createMockRequest('/static/main.js');
                const fileContent = Buffer.from('console.log("test")');
                mockFileSuccess(fileContent);

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(setHeaderSpy).toHaveBeenCalledWith(
                    'Cache-Control',
                    'public, immutable, max-age=604800'
                );
            });

            it('should not set cache headers for non-static files', async () => {
                const mockReq = createMockRequest('/index.html');
                const fileContent = Buffer.from('test');
                mockFileSuccess(fileContent);

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(setHeaderSpy).not.toHaveBeenCalled();
            });
        });

        describe('404 Handling', () => {
            it('should return 404 for missing files when fallbackStrategy is NONE', async () => {
                const mockReq = createMockRequest('/index.html');
                mockFileError();

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(sendStatusSpy).toHaveBeenCalledWith(404);
            });

            it('should return 404 for missing image files regardless of fallback strategy', async () => {
                const mockReq = createMockRequest('/images/logo.png');
                mockFileError();

                const config = {
                    ...baseConfig,
                    fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
                };

                const route = gcsRoute(config, undefined);
                await route(mockReq, mockRes as Response);

                expect(sendStatusSpy).toHaveBeenCalledWith(404);
            });
        });

        describe('Fallback Strategies', () => {
            it('should redirect to root when fallbackStrategy is REDIRECT_TO_ROOT', async () => {
                const mockReq = createMockRequest('/some/deep/path');
                mockFileError();

                const config = {
                    ...baseConfig,
                    fallbackStrategy: FallbackStrategy.REDIRECT_TO_ROOT
                };

                const route = gcsRoute(config, undefined);
                await route(mockReq, mockRes as Response);

                expect(redirectSpy).toHaveBeenCalledWith('/app');
            });

            it('should serve index.html when fallbackStrategy is SERVE_INDEX_HTML', async () => {
                const mockReq = createMockRequest('/some/route');
                let callCount = 0;
                mockBucket._mockFileDownload.mockImplementation((callback: Function) => {
                    callCount++;
                    if (callCount === 1) {
                        // First call fails
                        setImmediate(() => callback(fileNotFoundError()));
                    } else {
                        // Second call succeeds with index.html
                        setImmediate(() => callback(null, Buffer.from('<html lang="nb">index</html>')));
                    }
                });

                const config = {
                    ...baseConfig,
                    fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
                };

                const route = gcsRoute(config, undefined);
                await route(mockReq, mockRes as Response);

                expect(mockBucket.file).toHaveBeenCalledTimes(2);
                expect(sendSpy).toHaveBeenCalled();
            });
        });

        describe('Path Handling', () => {
            it('should handle root path correctly', async () => {
                const mockReq = createMockRequest('/');
                mockFileSuccess(Buffer.from('test'));

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(mockBucket.file).toHaveBeenCalledWith('index.html');
            });

            it('should handle paths with bucketContextPath', async () => {
                const mockReq = createMockRequest('/some/file.js');
                mockFileSuccess(Buffer.from('test'));

                const config = {
                    ...baseConfig,
                    bucketContextPath: 'build'
                };

                const route = gcsRoute(config, undefined);
                await route(mockReq, mockRes as Response);

                expect(mockBucket.file).toHaveBeenCalledWith('build/some/file.js');
            });

            it.each([
                '/../secret.json',
                '/%2e%2e/secret.json',
                '/%ZZ/secret.json'
            ])('should reject invalid path %s', async requestPath => {
                const route = gcsRoute({
                    ...baseConfig,
                    bucketContextPath: 'build'
                }, undefined);

                await route(createMockRequest(requestPath), mockRes as Response);

                expect(sendStatusSpy).toHaveBeenCalledWith(400);
                expect(mockBucket.file).not.toHaveBeenCalled();
            });

            it('bruker req.path uten queryparametere til filoppslaget', async () => {
                const mockReq = createMockRequest({
                    path: '/index.html',
                    originalUrl: '/app/index.html?version=123'
                });
                mockFileSuccess(Buffer.from('test'));

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(mockBucket.file).toHaveBeenCalledWith('index.html');
            });
        });
    });

    describe('Dekorator Injection - New Feature Tests', () => {
        const dekoratorConfig: JsonConfig.DekoratorConfig = {
            env: 'dev',
            simple: true,
            chatbot: false
        };

        async function serveBucketFile(
            path: string,
            content: Buffer,
            config: JsonConfig.DekoratorConfig | undefined
        ) {
            mockFileSuccess(content);
            const route = gcsRoute(baseConfig, config);
            await route(createMockRequest(path), mockRes as Response);
        }

        describe('index.html with dekorator config', () => {
            it('bevarer doctype og dokumentnoder ved dekoratørinjisering fra GCS', async () => {
                // Arrange
                const originalHtml = Buffer.from('<!doctype html><!-- før html --><html lang="nb"><head><meta charset="utf-8"></head><body>original</body></html>');

                // Act
                await serveBucketFile('/index.html', originalHtml, dekoratorConfig);

                // Assert
                const sentContent = sendSpy.mock.calls[0][0].toString();
                expect(sentContent).toContain('<!DOCTYPE html><!-- før html -->');
                expect(sentContent).toContain('mocked-with-dekorator');
                expect(new JSDOM(sentContent).window.document.compatMode).toBe('CSS1Compat');
                expect(mockCacheSet).toHaveBeenCalledWith('index.html', Buffer.from(sentContent));
            });

            it('legger ikke til doctype når originaldokumentet mangler det', async () => {
                // Arrange
                const originalHtml = Buffer.from('<html lang="nb"><head></head><body>original</body></html>');

                // Act
                await serveBucketFile('/index.html', originalHtml, dekoratorConfig);

                // Assert
                const sentContent = sendSpy.mock.calls[0][0].toString();
                expect(sentContent).not.toContain('<!DOCTYPE');
                expect(sentContent).toContain('mocked-with-dekorator');
                expect(new JSDOM(sentContent).window.document.compatMode).toBe('BackCompat');
            });

            it('should inject dekorator into index.html when config is provided', async () => {
                const originalHtml = Buffer.from('<html lang="nb"><body>original</body></html>');
                await serveBucketFile('/index.html', originalHtml, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalled();
                const sentBuffer = sendSpy.mock.calls[0][0];
                const sentContent = sentBuffer.toString();
                expect(sentContent).toContain('mocked-with-dekorator');
            });

            it('videresender dekoratørparametere ved henting fra GCS', async () => {
                // Arrange
                const config: JsonConfig.DekoratorConfig = {
                    env: 'dev',
                    simple: false,
                    chatbot: true,
                    context: 'samarbeidspartner',
                    simpleFooter: true,
                    shareScreen: false,
                    level: 'Level4',
                    logoutWarning: true
                };
                const originalHtml = Buffer.from('<html lang="nb"><head></head><body></body></html>');

                // Act
                await serveBucketFile('/index.html', originalHtml, config);

                // Assert
                expect(mockInjectDecoratorServerSideDocument).toHaveBeenCalledWith({
                    env: 'dev',
                    document: expect.any(Object),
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

            it('should serve index.html without injection when dekorator config is not provided', async () => {
                const originalHtml = Buffer.from('<html lang="nb"><body>original</body></html>');
                await serveBucketFile('/index.html', originalHtml, undefined);

                expect(sendSpy).toHaveBeenCalledWith(originalHtml);
            });

            it('should inject dekorator in fallback SERVE_INDEX_HTML scenario', async () => {
                const mockReq = createMockRequest('/some/spa/route');
                let callCount = 0;
                mockBucket._mockFileDownload.mockImplementation((callback: Function) => {
                    callCount++;
                    if (callCount === 1) {
                        setImmediate(() => callback(fileNotFoundError()));
                    } else {
                        setImmediate(() => callback(null, Buffer.from('<html lang="nb"><body>index</body></html>')));
                    }
                });

                const config = {
                    ...baseConfig,
                    fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
                };

                const route = gcsRoute(config, dekoratorConfig);
                await route(mockReq, mockRes as Response);

                expect(sendSpy).toHaveBeenCalled();
                const sentBuffer = sendSpy.mock.calls[0][0];
                const sentContent = sentBuffer.toString();
                expect(sentContent).toContain('mocked-with-dekorator');
            });
        });

        describe('Non-index.html files should not be affected', () => {
            it('should not inject dekorator into JavaScript files', async () => {
                const jsContent = Buffer.from('console.log("test")');
                await serveBucketFile('/main.js', jsContent, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(jsContent);
            });

            it('should not inject dekorator into CSS files', async () => {
                const cssContent = Buffer.from('body { color: red; }');
                await serveBucketFile('/styles.css', cssContent, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(cssContent);
            });

            it('should not inject dekorator into image files', async () => {
                const imageContent = Buffer.from([0x89, 0x50, 0x4E, 0x47]); // PNG header
                await serveBucketFile('/logo.png', imageContent, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(imageContent);
            });

            it('should not inject dekorator into JSON files', async () => {
                const jsonContent = Buffer.from('{"name": "app"}');
                await serveBucketFile('/manifest.json', jsonContent, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(jsonContent);
            });
        });

        describe('Dekorator injection error handling', () => {
            it('should fall back to original content if dekorator injection fails', async () => {
                mockInjectDecoratorServerSideDocument.mockRejectedValueOnce(new Error('Injection failed'));

                const originalHtml = Buffer.from('<html lang="nb"><body>original</body></html>');
                await serveBucketFile('/index.html', originalHtml, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(originalHtml);
            });
        });

        describe('Cache behavior with dekorator injection', () => {
            it('lagrer HTML med både originalt innhold og dekoratør i cache', async () => {
                // Arrange
                const originalHtml = Buffer.from('<html lang="nb"><body>original</body></html>');

                // Act
                await serveBucketFile('/index.html', originalHtml, dekoratorConfig);

                // Assert
                const sentContent = sendSpy.mock.calls[0][0] as Buffer;
                expect(sentContent.toString()).toContain('original');
                expect(sentContent.toString()).toContain('mocked-with-dekorator');
                expect(mockCacheSet).toHaveBeenCalledWith('index.html', sentContent);
            });

            it('should serve cached decorator-injected content without re-injecting on subsequent requests', async () => {
                const mockReq = createMockRequest('/index.html');
                const cachedInjectedHtml = Buffer.from('<html lang="nb"><head></head><body>mocked-with-dekorator</body></html>');

                // Set up cache to return already-injected content
                mockCacheGet.mockReturnValue(cachedInjectedHtml);

                const route = gcsRoute(baseConfig, dekoratorConfig);
                await route(mockReq, mockRes as Response);

                // Bucket should not be called since content is cached
                expect(mockBucket.file).not.toHaveBeenCalled();

                // Decorator injection should NOT be called again since we're serving cached injected content
                expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();

                // Verify response contains the cached injected content
                expect(sendSpy).toHaveBeenCalled();
                const sentBuffer = sendSpy.mock.calls[0][0];
                const sentContent = sentBuffer.toString();
                expect(sentContent).toContain('mocked-with-dekorator');
            });
        });

        describe('Different path types with decorator injection', () => {
            describe('WITH decorator config', () => {
                it('should inject decorator for root path (empty after context)', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>root</body></html>');
                    await serveBucketFile('', originalHtml, dekoratorConfig);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalled();
                    const sentContent = sendSpy.mock.calls[0][0].toString();
                    expect(sentContent).toContain('mocked-with-dekorator');
                });

                it('should inject decorator for single slash path', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>slash</body></html>');
                    await serveBucketFile('/', originalHtml, dekoratorConfig);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalled();
                    const sentContent = sendSpy.mock.calls[0][0].toString();
                    expect(sentContent).toContain('mocked-with-dekorator');
                });

                it('should inject decorator for explicit index.html path', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>explicit</body></html>');
                    await serveBucketFile('/index.html', originalHtml, dekoratorConfig);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalled();
                    const sentContent = sendSpy.mock.calls[0][0].toString();
                    expect(sentContent).toContain('mocked-with-dekorator');
                });

                it('should inject decorator for unknown path with SERVE_INDEX_HTML fallback', async () => {
                    const mockReq = createMockRequest('/unknown/route');
                    let callCount = 0;
                    mockBucket._mockFileDownload.mockImplementation((callback: Function) => {
                        callCount++;
                        if (callCount === 1) {
                            // First call for unknown/route fails
                            setImmediate(() => callback(fileNotFoundError()));
                        } else {
                            // Second call for index.html succeeds
                            setImmediate(() => callback(null, Buffer.from('<html lang="nb"><body>fallback</body></html>')));
                        }
                    });

                    const config = {
                        ...baseConfig,
                        fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
                    };

                    const route = gcsRoute(config, dekoratorConfig);
                    await route(mockReq, mockRes as Response);

                    expect(mockBucket.file).toHaveBeenCalledTimes(2);
                    expect(mockBucket.file).toHaveBeenCalledWith('unknown/route');
                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalled();
                    const sentContent = sendSpy.mock.calls[0][0].toString();
                    expect(sentContent).toContain('mocked-with-dekorator');
                });

                it('should inject decorator for deep nested unknown path with SERVE_INDEX_HTML fallback', async () => {
                    const mockReq = createMockRequest('/some/deep/nested/route');
                    let callCount = 0;
                    mockBucket._mockFileDownload.mockImplementation((callback: Function) => {
                        callCount++;
                        if (callCount === 1) {
                            setImmediate(() => callback(fileNotFoundError()));
                        } else {
                            setImmediate(() => callback(null, Buffer.from('<html lang="nb"><body>deep-fallback</body></html>')));
                        }
                    });

                    const config = {
                        ...baseConfig,
                        fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
                    };

                    const route = gcsRoute(config, dekoratorConfig);
                    await route(mockReq, mockRes as Response);

                    expect(sendSpy).toHaveBeenCalled();
                    const sentContent = sendSpy.mock.calls[0][0].toString();
                    expect(sentContent).toContain('mocked-with-dekorator');
                });
            });

            describe('WITHOUT decorator config', () => {
                it('should serve original HTML for root path without injection', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>root-no-inject</body></html>');
                    await serveBucketFile('', originalHtml, undefined);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalledWith(originalHtml);
                    expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();
                });

                it('should serve original HTML for single slash path without injection', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>slash-no-inject</body></html>');
                    await serveBucketFile('/', originalHtml, undefined);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalledWith(originalHtml);
                    expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();
                });

                it('should serve original HTML for explicit index.html path without injection', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>explicit-no-inject</body></html>');
                    await serveBucketFile('/index.html', originalHtml, undefined);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalledWith(originalHtml);
                    expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();
                });

                it('should serve original HTML for unknown path with SERVE_INDEX_HTML fallback without injection', async () => {
                    const mockReq = createMockRequest('/unknown/route');
                    let callCount = 0;
                    mockBucket._mockFileDownload.mockImplementation((callback: Function) => {
                        callCount++;
                        if (callCount === 1) {
                            setImmediate(() => callback(fileNotFoundError()));
                        } else {
                            setImmediate(() => callback(null, Buffer.from('<html lang="nb"><body>fallback-no-inject</body></html>')));
                        }
                    });

                    const config = {
                        ...baseConfig,
                        fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
                    };

                    const route = gcsRoute(config, undefined);
                    await route(mockReq, mockRes as Response);

                    expect(mockBucket.file).toHaveBeenCalledTimes(2);
                    expect(sendSpy).toHaveBeenCalled();
                    const sentBuffer = sendSpy.mock.calls[0][0];
                    expect(sentBuffer.toString()).toBe('<html lang="nb"><body>fallback-no-inject</body></html>');
                    expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();
                });

                it('should serve original HTML for deep nested unknown path with SERVE_INDEX_HTML fallback without injection', async () => {
                    const mockReq = createMockRequest('/some/deep/nested/route');
                    let callCount = 0;
                    mockBucket._mockFileDownload.mockImplementation((callback: Function) => {
                        callCount++;
                        if (callCount === 1) {
                            setImmediate(() => callback(fileNotFoundError()));
                        } else {
                            setImmediate(() => callback(null, Buffer.from('<html lang="nb"><body>deep-fallback-no-inject</body></html>')));
                        }
                    });

                    const config = {
                        ...baseConfig,
                        fallbackStrategy: FallbackStrategy.SERVE_INDEX_HTML
                    };

                    const route = gcsRoute(config, undefined);
                    await route(mockReq, mockRes as Response);

                    expect(sendSpy).toHaveBeenCalled();
                    const sentBuffer = sendSpy.mock.calls[0][0];
                    expect(sentBuffer.toString()).toBe('<html lang="nb"><body>deep-fallback-no-inject</body></html>');
                    expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();
                });
            });
        });
    });

    describe('Edge Cases', () => {
        it('should handle paths without context path prefix', async () => {
            const mockReq = createMockRequest('/other/path');
            mockFileError();

            const route = gcsRoute(baseConfig, undefined);
            await route(mockReq, mockRes as Response);

            expect(sendStatusSpy).toHaveBeenCalledWith(404);
        });

        it('should handle empty path correctly', async () => {
            const mockReq = createMockRequest('/');
            mockFileSuccess(Buffer.from('test'));

            const route = gcsRoute(baseConfig, undefined);
            await route(mockReq, mockRes as Response);

            expect(mockBucket.file).toHaveBeenCalledWith('index.html');
        });
    });
});
