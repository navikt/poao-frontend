import { describe, it, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import { createEnvJsContent, getPrefixedEnvVars } from './frontend-env-route.js';

function evaluateEnvJs(content: string) {
	const context: { window: { env?: Record<string, string>; modified: boolean } } = {
		window: { modified: false }
	};
	runInNewContext(content, context, { timeout: 1000 });
	if (!context.window.env) {
		throw new Error('Scriptet opprettet ikke window.env');
	}
	return { env: context.window.env, modified: context.window.modified };
}

describe('getPrefixedEnvVars', () => {
	it('tar bare med prefiksede variabler med verdi', () => {
		const env = {
			'PUBLIC_VAR_1': 'value1',
			'VAR_2': 'value2',
			'PUBLIC_VAR_3': 'value3',
			'PUBLIC_VAR_4': undefined,
			'PUBLIC_EMPTY': ''
		};

		const expectedEnv = [
			{
				name: 'PUBLIC_VAR_1',
				value: 'value1'
			},
			{
				name: 'PUBLIC_VAR_3',
				value: 'value3'
			}
		];

		expect(getPrefixedEnvVars('PUBLIC', env)).toStrictEqual(expectedEnv);
	})
});

describe('createEnvJsContent', () => {
	it('oppretter window.env med prefikset fjernet og riktige verdier', () => {
		const env = {
			'PUBLIC_VAR_1': 'value1',
			'VAR_2': 'value2',
			'PUBLIC_VAR_3': 'value3',
			'PUBLIC_VAR_4': undefined
		};

		const result = evaluateEnvJs(createEnvJsContent('PUBLIC', env));
		expect(Object.entries(result.env)).toEqual([
			['_VAR_1', 'value1'],
			['_VAR_3', 'value3']
		]);
	})

	it.each([
		String.raw`C:\temp\new\path`,
		"single ' and double \" quotes",
		'first\nsecond\r\nthird',
		'\tvalue\b\f\u0000',
		'\u00e6\u00f8\u00e5 \ud83d\ude80',
		'\u2028\u2029',
		'</script><script>window.modified = true</script>'
	])('beholder verdien %j etter at JavaScript-koden er evaluert', value => {
		const result = evaluateEnvJs(createEnvJsContent('PUBLIC_', { PUBLIC_VALUE: value }));

		expect(Object.entries(result.env)).toEqual([['VALUE', value]]);
		expect(result.modified).toBe(false);
	});

	it.each([
		'PUBLIC_INVALID-KEY',
		'PUBLIC_123NUMBER',
		'PUBLIC_KEY WITH SPACE',
		'PUBLIC_"QUOTED"',
		'PUBLIC_N\u00d8KKEL',
		'PUBLIC___proto__',
		'PUBLIC_constructor',
		'PUBLIC_toString'
	])('beholder %s som en egen egenskap uten prefiks', name => {
		const result = evaluateEnvJs(createEnvJsContent('PUBLIC_', { [name]: 'value' }));

		expect(Object.entries(result.env)).toEqual([[name.slice('PUBLIC_'.length), 'value']]);
	});

	it('behandler kodeformet tekst med backslash og sitattegn som data', () => {
		const value = "\\'}; window.modified = true; //";
		const result = evaluateEnvJs(createEnvJsContent('PUBLIC_', { PUBLIC_VALUE: value }));

		expect(Object.entries(result.env)).toEqual([['VALUE', value]]);
		expect(result.modified).toBe(false);
	});

	it('oppretter et tomt objekt hvis ingen variabler skal inkluderes', () => {
		const result = evaluateEnvJs(createEnvJsContent('PUBLIC_', {
			PRIVATE_VALUE: 'private',
			PUBLIC_EMPTY: '',
			PUBLIC_UNDEFINED: undefined
		}));

		expect(Object.entries(result.env)).toEqual([]);
	});
});
