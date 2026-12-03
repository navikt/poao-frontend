import { describe, it, expect, vi, beforeEach, Mock } from 'vitest';
import { Request, Response } from 'express';
import { gcsRoute } from './gcs-route.js';
import { FallbackStrategy } from '../config/base-config.js';
import { JsonConfig } from '../config/app-config-resolver.js';
import express from 'express';
import { once } from 'node:events';
import { setModiaContext } from '../utils/modiacontextholder/setModiaContext.js';
import { errorHandlerMiddleware } from '../middleware/error-handler-middleware.js';
import { logger } from '../utils/logger.js';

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
        mockInjectDecoratorServerSideDocument: vi.fn((_config: any) => {
            return Promise.resolve({
                documentElement: {
                    outerHTML: '<html lang="nb"><head></head><body>mocked-with-dekorator</body></html>'
                }
            });
        })
    };
});

vi.mock('jsdom', () => {
    return {
        JSDOM: class {
            window: any;
            constructor(_html: any) {
                this.window = {
                    document: {
                        documentElement: {
                            outerHTML: '<html lang="nb"><head></head><body>mocked-with-dekorator</body></html>'
                        }
                    }
                };
            }
        }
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
            path: '/app/index.html',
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

    describe('Existing Features - Regression Tests', () => {
        describe('HTTP Method Handling', () => {
            it('should reject non-GET requests with 405', async () => {
                const mockReq = createMockRequest({ method: 'POST', path: '/app/index.html' });
                const route = gcsRoute(baseConfig, undefined);

                await route(mockReq, mockRes as Response);

                expect(sendStatusSpy).toHaveBeenCalledWith(405);
                expect(mockBucket.file).not.toHaveBeenCalled();
            });

            it('should allow GET requests', async () => {
                const mockReq = createMockRequest('/app/index.html');
                mockFileSuccess(Buffer.from('test content'));

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);
                expect(mockBucket.file).toHaveBeenCalled();
            });
        });

        describe('File Serving', () => {
            it('should serve existing files from bucket', async () => {
                const mockReq = createMockRequest('/app/index.html');
                const fileContent = Buffer.from('test content');
                mockFileSuccess(fileContent);

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                expect(contentTypeSpy).toHaveBeenCalled();
                expect(sendSpy).toHaveBeenCalledWith(fileContent);
            });

            it('should serve static files with cache headers', async () => {
                const mockReq = createMockRequest('/app/static/main.js');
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
                const mockReq = createMockRequest('/app/index.html');
                const fileContent = Buffer.from('test');
                mockFileSuccess(fileContent);

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(setHeaderSpy).not.toHaveBeenCalled();
            });
        });

        describe('404 Handling', () => {
            it('should return 404 for missing files when fallbackStrategy is NONE', async () => {
                const mockReq = createMockRequest('/app/index.html');
                mockFileError();

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(sendStatusSpy).toHaveBeenCalledWith(404);
            });

            it('should return 404 for missing image files regardless of fallback strategy', async () => {
                const mockReq = createMockRequest('/app/images/logo.png');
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
                const mockReq = createMockRequest('/app/some/deep/path');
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
                const mockReq = createMockRequest('/app/some/route');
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
                const mockReq = createMockRequest('/app');
                mockFileSuccess(Buffer.from('test'));

                const route = gcsRoute(baseConfig, undefined);
                await route(mockReq, mockRes as Response);

                expect(mockBucket.file).toHaveBeenCalledWith('index.html');
            });

            it('should handle paths with bucketContextPath', async () => {
                const mockReq = createMockRequest('/app/some/file.js');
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
                '/app/../secret.json',
                '/app/%2e%2e/secret.json',
                '/app/%ZZ/secret.json'
            ])('should reject invalid path %s', async requestPath => {
                const route = gcsRoute({
                    ...baseConfig,
                    bucketContextPath: 'build'
                }, undefined);

                await route(createMockRequest(requestPath), mockRes as Response);

                expect(sendStatusSpy).toHaveBeenCalledWith(400);
                expect(mockBucket.file).not.toHaveBeenCalled();
            });

            it('should strip query parameters from paths', async () => {
                const mockReq = createMockRequest('/app/index.html?version=123');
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
            it('should inject dekorator into index.html when config is provided', async () => {
                const originalHtml = Buffer.from('<html lang="nb"><body>original</body></html>');
                await serveBucketFile('/app/index.html', originalHtml, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalled();
                const sentBuffer = sendSpy.mock.calls[0][0];
                const sentContent = sentBuffer.toString();
                expect(sentContent).toContain('mocked-with-dekorator');
            });

            it('should serve index.html without injection when dekorator config is not provided', async () => {
                const originalHtml = Buffer.from('<html lang="nb"><body>original</body></html>');
                await serveBucketFile('/app/index.html', originalHtml, undefined);

                expect(sendSpy).toHaveBeenCalledWith(originalHtml);
            });

            it('should inject dekorator in fallback SERVE_INDEX_HTML scenario', async () => {
                const mockReq = createMockRequest('/app/some/spa/route');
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
                await serveBucketFile('/app/main.js', jsContent, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(jsContent);
            });

            it('should not inject dekorator into CSS files', async () => {
                const cssContent = Buffer.from('body { color: red; }');
                await serveBucketFile('/app/styles.css', cssContent, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(cssContent);
            });

            it('should not inject dekorator into image files', async () => {
                const imageContent = Buffer.from([0x89, 0x50, 0x4E, 0x47]); // PNG header
                await serveBucketFile('/app/logo.png', imageContent, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(imageContent);
            });

            it('should not inject dekorator into JSON files', async () => {
                const jsonContent = Buffer.from('{"name": "app"}');
                await serveBucketFile('/app/manifest.json', jsonContent, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(jsonContent);
            });
        });

        describe('Dekorator injection error handling', () => {
            it('should fall back to original content if dekorator injection fails', async () => {
                mockInjectDecoratorServerSideDocument.mockRejectedValueOnce(new Error('Injection failed'));

                const originalHtml = Buffer.from('<html lang="nb"><body>original</body></html>');
                await serveBucketFile('/app/index.html', originalHtml, dekoratorConfig);

                expect(sendSpy).toHaveBeenCalledWith(originalHtml);
            });
        });

        describe('Cache behavior with dekorator injection', () => {
            it('should update cache with decorator-injected HTML when dekorator config is provided', async () => {
                const originalHtml = Buffer.from('<html lang="nb"><body>original</body></html>');
                await serveBucketFile('/app/index.html', originalHtml, dekoratorConfig);

                // Verify cache was set
                expect(mockCacheSet).toHaveBeenCalled();

                // The cache should be updated with INJECTED content, not original
                const cacheSetCalls = mockCacheSet.mock.calls;
                expect(cacheSetCalls.length).toBeGreaterThan(0);

                const cachedContent = cacheSetCalls[cacheSetCalls.length - 1][1]; // Get the content that was cached
                const cachedContentString = cachedContent.toString();

                // IMPORTANT: The cached content should be the INJECTED content
                expect(cachedContentString).toContain('mocked-with-dekorator');
                expect(cachedContentString).not.toContain('original'); // Should NOT be the original

                // Verify that the response contains injected content
                expect(sendSpy).toHaveBeenCalled();
                const sentBuffer = sendSpy.mock.calls[0][0];
                const sentContent = sentBuffer.toString();
                expect(sentContent).toContain('mocked-with-dekorator');
            });

            it('should serve cached decorator-injected content without re-injecting on subsequent requests', async () => {
                const mockReq = createMockRequest('/app/index.html');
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
                    await serveBucketFile('/app', originalHtml, dekoratorConfig);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalled();
                    const sentContent = sendSpy.mock.calls[0][0].toString();
                    expect(sentContent).toContain('mocked-with-dekorator');
                });

                it('should inject decorator for single slash path', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>slash</body></html>');
                    await serveBucketFile('/app/', originalHtml, dekoratorConfig);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalled();
                    const sentContent = sendSpy.mock.calls[0][0].toString();
                    expect(sentContent).toContain('mocked-with-dekorator');
                });

                it('should inject decorator for explicit index.html path', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>explicit</body></html>');
                    await serveBucketFile('/app/index.html', originalHtml, dekoratorConfig);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalled();
                    const sentContent = sendSpy.mock.calls[0][0].toString();
                    expect(sentContent).toContain('mocked-with-dekorator');
                });

                it('should inject decorator for unknown path with SERVE_INDEX_HTML fallback', async () => {
                    const mockReq = createMockRequest('/app/unknown/route');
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
                    const mockReq = createMockRequest('/app/some/deep/nested/route');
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
                    await serveBucketFile('/app', originalHtml, undefined);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalledWith(originalHtml);
                    expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();
                });

                it('should serve original HTML for single slash path without injection', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>slash-no-inject</body></html>');
                    await serveBucketFile('/app/', originalHtml, undefined);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalledWith(originalHtml);
                    expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();
                });

                it('should serve original HTML for explicit index.html path without injection', async () => {
                    const originalHtml = Buffer.from('<html lang="nb"><body>explicit-no-inject</body></html>');
                    await serveBucketFile('/app/index.html', originalHtml, undefined);

                    expect(mockBucket.file).toHaveBeenCalledWith('index.html');
                    expect(sendSpy).toHaveBeenCalledWith(originalHtml);
                    expect(mockInjectDecoratorServerSideDocument).not.toHaveBeenCalled();
                });

                it('should serve original HTML for unknown path with SERVE_INDEX_HTML fallback without injection', async () => {
                    const mockReq = createMockRequest('/app/unknown/route');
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
                    const mockReq = createMockRequest('/app/some/deep/nested/route');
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
            const mockReq = createMockRequest('/app/');
            mockFileSuccess(Buffer.from('test'));

            const route = gcsRoute(baseConfig, undefined);
            await route(mockReq, mockRes as Response);

            expect(mockBucket.file).toHaveBeenCalledWith('index.html');
        });
    });
});
