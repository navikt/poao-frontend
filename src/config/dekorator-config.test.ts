import { describe, expect, it } from 'vitest';
import { resolveDekoratorConfig } from './dekorator-config.js';

describe('dekoratørkonfigurasjon', () => {
    it('beholder eksisterende standardverdier uten valgfrie parametere', () => {
        // Arrange
        const config = JSON.parse('{"env":"dev"}');

        // Act
        const result = resolveDekoratorConfig(config);

        // Assert
        expect(result).toEqual({ env: 'dev', simple: true, chatbot: false });
    });

    it('beholder false for parametere som er slått av', () => {
        // Arrange
        const config = {
            env: 'prod' as const,
            simple: false,
            chatbot: true,
            context: 'samarbeidspartner' as const,
            simpleFooter: true,
            shareScreen: false,
            level: 'Level4',
            logoutWarning: false
        };

        // Act
        const result = resolveDekoratorConfig(config);

        // Assert
        expect(result).toEqual(config);
    });

    it.each([
        ['context', '"ukjent"'],
        ['level', '"Level5"'],
        ['simpleFooter', '"true"'],
        ['shareScreen', 'null'],
        ['logoutWarning', '1']
    ])('avviser ugyldig verdi for %s', (field, value) => {
        // Arrange
        const config = JSON.parse(`{"env":"dev","${field}":${value}}`);

        // Act and Assert
        expect(() => resolveDekoratorConfig(config)).toThrow(`'${field}'`);
    });
});
