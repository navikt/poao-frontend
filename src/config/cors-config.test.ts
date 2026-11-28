import { describe, expect, it } from 'vitest';
import {
    DEFAULT_CORS_CREDENTIALS,
    DEFAULT_CORS_MAX_AGE,
    resolveCorsConfig
} from './cors-config.js';

describe('resolveCorsConfig', () => {
    it('bruker standardverdier når konfigurasjonen mangler', () => {
        expect(resolveCorsConfig(undefined)).toEqual({
            origin: undefined,
            credentials: DEFAULT_CORS_CREDENTIALS,
            maxAge: DEFAULT_CORS_MAX_AGE,
            allowedHeaders: undefined
        });
    });

    it('beholder credentials false og maxAge 0', () => {
        expect(resolveCorsConfig({
            origin: 'https://example.invalid',
            credentials: false,
            maxAge: 0,
            allowedHeaders: ['Content-Type']
        })).toEqual({
            origin: 'https://example.invalid',
            credentials: false,
            maxAge: 0,
            allowedHeaders: ['Content-Type']
        });
    });

    it('bruker standardverdier for null uten å behandle false og 0 som manglende', () => {
        const config = resolveCorsConfig(JSON.parse('{"credentials":null,"maxAge":null}'));

        expect(config.credentials).toBe(DEFAULT_CORS_CREDENTIALS);
        expect(config.maxAge).toBe(DEFAULT_CORS_MAX_AGE);
    });

    it.each([-1, 0, 1, 7200])('beholder numerisk maxAge %s', maxAge => {
        expect(resolveCorsConfig({ maxAge }).maxAge).toBe(maxAge);
    });

    it.each(['"false"', '""', '0', '1', '{}', '[]'])('avviser credentials av feil type %s', value => {
        expect(() => resolveCorsConfig(JSON.parse(`{"credentials":${value}}`)))
            .toThrow("CORS 'credentials' must be a boolean");
    });

    it.each(['"7200"', 'true', 'false', '{}', '[]'])('avviser maxAge av feil type %s', value => {
        expect(() => resolveCorsConfig(JSON.parse(`{"maxAge":${value}}`)))
            .toThrow("CORS 'maxAge' must be a finite number");
    });

    it.each([NaN, Infinity, -Infinity])('avviser ikke-endelig maxAge %s', maxAge => {
        expect(() => resolveCorsConfig({ maxAge }))
            .toThrow("CORS 'maxAge' must be a finite number");
    });
});
