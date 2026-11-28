import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'iovalkey';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createValkeyCache } from './valkey-token-store.js';

const state = vi.hoisted((): { client?: Redis; errors: Error[] } => ({ errors: [] }));
const execFileAsync = promisify(execFile);
const projectDir = fileURLToPath(new URL('../../../../', import.meta.url));

vi.mock(import('iovalkey'), async importOriginal => {
    const actual = await importOriginal();
    // Observerer den ekte klienten; nettverk, retries og quit er ikke mocket.
    const ObservedRedis = new Proxy(actual.Redis, {
        construct(target, args, newTarget) {
            const client: unknown = Reflect.construct(target, args, newTarget);
            if (!(client instanceof actual.Redis)) {
                throw new Error('Valkey-konstruktoren returnerte feil klienttype');
            }
            state.client = client;
            client.on('error', (error: Error) => state.errors.push(error));
            return client;
        }
    });
    return { ...actual, Redis: ObservedRedis };
});

vi.mock('../../logger.js', () => ({
    logger: { error: vi.fn(), warn: vi.fn() }
}));

describe('Valkey-lagerets close med ekte klient', () => {
    beforeEach(() => {
        state.client = undefined;
        state.errors = [];
    });

    it.each([
        { name: 'venter under TLS-tilkobling', rejectConnection: false },
        { name: 'venter mellom nye tilkoblingsforsok', rejectConnection: true }
    ])('lukker sockets og stopper retries mens klienten $name', async ({ rejectConnection }) => {
        const sockets = new Set<Socket>();
        let connections = 0;
        const endpoint = createServer(socket => {
            connections++;
            sockets.add(socket);
            socket.once('close', () => sockets.delete(socket));
            socket.resume();
            if (rejectConnection) {
                socket.destroy();
            }
        });
        endpoint.listen(0, '127.0.0.1');
        try {
            await once(endpoint, 'listening');
            const address = endpoint.address();
            if (!address || typeof address === 'string') {
                throw new Error('Testserveren mangler en TCP-port');
            }
            const connected = once(endpoint, 'connection');
            const cache = createValkeyCache({
                host: '127.0.0.1',
                port: String(address.port),
                uri: `rediss://127.0.0.1:${address.port}`,
                username: '',
                password: ''
            });
            const client = state.client;
            if (!client) {
                throw new Error('Valkey-lageret opprettet ingen klient');
            }
            const retryStarted = rejectConnection
                ? new Promise<number>(resolve => client.once('reconnecting', resolve))
                : undefined;
            await connected;
            const retryDelay = retryStarted ? await retryStarted : 50;
            if (rejectConnection) {
                expect(state.errors.length).toBeGreaterThan(0);
                expect(client.status).toBe('reconnecting');
            } else {
                expect(sockets.size).toBe(1);
                expect(client.status).not.toBe('ready');
            }

            await cache.close();
            await vi.waitFor(() => expect(sockets.size).toBe(0), {
                timeout: 3000
            });

            const connectionsAtClose = connections;
            await new Promise<void>(resolve => setTimeout(resolve, retryDelay + 100));
            expect(connections).toBe(connectionsAtClose);
            expect(sockets.size).toBe(0);
        } finally {
            state.client?.disconnect();
            for (const socket of sockets) {
                socket.destroy();
            }
            await new Promise<void>((resolve, reject) => {
                endpoint.close(error => error ? reject(error) : resolve());
            });
        }
    });

    it('avslutter faktisk server med exitkode 1 etter oppstartsfeil med Valkey', async () => {
        await execFileAsync('pnpm', ['build'], { cwd: projectDir });
        const sockets = new Set<Socket>();
        const endpoint = createServer(socket => {
            sockets.add(socket);
            socket.resume();
            socket.once('close', () => sockets.delete(socket));
        });
        const blocker = createServer(socket => socket.destroy());
        endpoint.listen(0, '127.0.0.1');
        blocker.listen(0);
        let child: ReturnType<typeof spawn> | undefined;
        try {
            await Promise.all([once(endpoint, 'listening'), once(blocker, 'listening')]);
            const valkeyAddress = endpoint.address();
            const httpAddress = blocker.address();
            if (!valkeyAddress || typeof valkeyAddress === 'string'
                || !httpAddress || typeof httpAddress === 'string') {
                throw new Error('Testserverne mangler TCP-porter');
            }

            child = spawn(process.execPath, ['dist/server.js'], {
                cwd: projectDir,
                env: {
                    JSON_CONFIG: JSON.stringify({
                        port: httpAddress.port,
                        auth: {
                            loginProvider: 'AZURE_AD',
                            tokenCacheConfig: { valkeyInstanceName: 'startup_test' }
                        },
                        proxies: [{
                            fromPath: '/api',
                            toUrl: 'https://example.invalid',
                            toApp: { cluster: 'dev-gcp', namespace: 'test', name: 'test-app' }
                        }]
                    }),
                    VALKEY_URI_STARTUP_TEST: `rediss://127.0.0.1:${valkeyAddress.port}`,
                    VALKEY_HOST_STARTUP_TEST: '127.0.0.1',
                    VALKEY_PORT_STARTUP_TEST: String(valkeyAddress.port),
                    VALKEY_USERNAME_STARTUP_TEST: 'test',
                    VALKEY_PASSWORD_STARTUP_TEST: 'test-only-password'
                },
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 5000,
                killSignal: 'SIGKILL'
            });
            let output = '';
            child.stdout?.setEncoding('utf8');
            child.stderr?.setEncoding('utf8');
            child.stdout?.on('data', (text: string) => { output += text; });
            child.stderr?.on('data', (text: string) => { output += text; });
            const [code, signal] = await once(child, 'close');

            expect(output).toContain('EADDRINUSE');
            expect(output).not.toContain('Server started successfully');
            expect(signal).toBeNull();
            expect(code).toBe(1);
            await vi.waitFor(() => expect(sockets.size).toBe(0));
        } finally {
            if (child && child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
            for (const socket of sockets) {
                socket.destroy();
            }
            await Promise.all([endpoint, blocker].map(server => new Promise<void>((resolve, reject) => {
                server.close(error => error ? reject(error) : resolve());
            })));
        }
    }, 30000);
});
