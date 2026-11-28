import { Request, Response } from 'express';

const PUBLIC_ENV_PREFIX = 'PUBLIC_';

export function frontendEnvRoute() {
	const envJsFileContent = createEnvJsContent(PUBLIC_ENV_PREFIX, process.env);

	return (_req: Request, res: Response) => {
		res.contentType('application/javascript');
		res.setHeader('Cache-Control', 'no-cache');
		res.send(envJsFileContent);
	};
}

export function createEnvJsContent(publicEnvPrefix: string, env: ProcessEnv): string {
	const publicEnvVars = getPrefixedEnvVars(publicEnvPrefix, env);

	// map lager [navn uten prefiks, verdi]-par; Object.fromEntries samler parene til et objekt.
	// Tupletypen [string, string] sikrer at hvert par inneholder akkurat et navn og en verdi.
	const publicEnv = Object.fromEntries(publicEnvVars.map(({ name, value }): [string, string] => [
		name.slice(publicEnvPrefix.length),
		value
	]));
	const json = JSON.stringify(publicEnv);

	// JSON.parse bevarer __proto__ som en egen egenskap, uten objektliteralens spesialbehandling.
	// Den ytre serialiseringen beskytter JSON-teksten som en JavaScript-streng.
	return `window.env = JSON.parse(${JSON.stringify(json)});`;
}

export function getPrefixedEnvVars(prefix: string, env: ProcessEnv): EnvVar[] {
	return Object.entries(env).filter(([name, value]) => {
		return typeof name === 'string' && name.startsWith(prefix) && value;
	}).map(([name, value]) => {
		return {
			name: name as string,
			value: value as string
		};
	});
}

interface ProcessEnv {
	[key: string]: string | undefined
}

interface EnvVar {
	name: string;
	value: string;
}
