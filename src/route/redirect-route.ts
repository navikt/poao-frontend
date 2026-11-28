import { Request, Response } from 'express';
import { joinUrlPath } from "../utils/utils.js";
import { logger } from '../utils/logger.js';

export interface RedirectRouterConfig {
	fromPath: string
	to: string
	preserveContextPath: boolean
	contextPath?: string
}

export function redirectRoute(config: RedirectRouterConfig) {
	const configuredTarget = config.to.trim();
	// Ufullstendige HTTP-mål som 'http:' kan gjøre stisuffikset til en ekstern host.
	if (
		/[\u0000-\u001f\u007f\\]/.test(configuredTarget)
		|| (/^[a-z][a-z0-9+.-]*:/i.test(configuredTarget) && !/^https?:\/\/[^/\\?#]/i.test(configuredTarget))
	) {
		throw new Error('Redirect target must be a relative URL or a complete HTTP(S) URL');
	}

	// To ulike origins og protokoller hindrer at et eksternt mål tilfeldigvis matcher én referanse-origin.
	const allowedOrigins = ['http://redirect-base.invalid', 'https://redirect-base-alt.invalid'].map(base => {
		const parsed = parseHttpRedirectTarget(config.to, base);
		if (!parsed) {
			throw new Error('Invalid HTTP(S) redirect target');
		}
		return { base, origin: parsed.origin, protocol: parsed.protocol };
	});

	return (req: Request, res: Response) => {
		let path = '';

		if (config.preserveContextPath) {
			path = req.path;
		} else if (config.fromPath.endsWith('/*')) {
			// app.get beholder application context path i req.path, så hele prefikset må fjernes.
			const sourcePrefix = joinUrlPath(config.contextPath ?? '/', config.fromPath.slice(0, -2));
			// Express matcher uten hensyn til store/små bokstaver. Behold likevel suffiksets case og URL-koding.
			const matchedPrefix = req.path.slice(0, sourcePrefix.length);
			// Rotprefikset '/' må beholdes, ellers blir query-only mål relative til gjeldende katalog.
			path = sourcePrefix !== '/' && matchedPrefix.toLowerCase() === sourcePrefix.toLowerCase()
				? req.path.slice(sourcePrefix.length)
				: req.path;
		}

		const target = path ? appendPath(config.to, path) : config.to;
		const redirectTarget = appendRequestQuery(target, req.originalUrl);
		if (!isSafeRedirectTarget(redirectTarget, allowedOrigins)) {
			logger.warn('Rejected redirect target that changes the configured origin or protocol');
			res.sendStatus(400);
			return;
		}
		res.redirect(redirectTarget);
	};
}

/**
 * Legger stien foran målets query og fragment uten å endre URL-kodingen.
 */
function appendPath(target: string, path: string): string {
	const suffixIndex = target.search(/[?#]/);
	if (suffixIndex < 0) {
		return joinUrlPath(target, path);
	}
	return joinUrlPath(target.slice(0, suffixIndex), path) + target.slice(suffixIndex);
}

/**
 * Fletter forespørselens opprinnelige query inn i målet, foran et eventuelt fragment.
 * Beholder kodingen, parameterrekkefølgen og gjentatte parametere.
 */
function appendRequestQuery(target: string, originalUrl: string): string {
	const queryIndex = originalUrl.indexOf('?');
	if (queryIndex < 0 || queryIndex === originalUrl.length - 1) {
		return target;
	}
	const query = originalUrl.slice(queryIndex + 1);

	const fragmentIndex = target.indexOf('#');
	const url = fragmentIndex < 0 ? target : target.slice(0, fragmentIndex);
	const fragment = fragmentIndex < 0 ? '' : target.slice(fragmentIndex);
	let separator = '?';
	if (url.includes('?')) {
		separator = url.endsWith('?') || url.endsWith('&') ? '' : '&';
	}
	return `${url}${separator}${query}${fragment}`;
}

/**
 * Kontrollerer at brukerens sti og query ikke endrer konfigurert origin eller protokoll.
 * Tillater betrodde eksterne mål og sender URL-strengen videre uten normalisering.
 */
function isSafeRedirectTarget(
	target: string,
	allowedOrigins: ReadonlyArray<{ base: string; origin: string; protocol: string }>
): boolean {
	return allowedOrigins.every(allowed => {
		const parsed = parseHttpRedirectTarget(target, allowed.base);
		return parsed !== undefined && parsed.origin === allowed.origin && parsed.protocol === allowed.protocol;
	});
}

/**
 * Parser URL-en bare for sikkerhetskontroll. Ugyldige URL-er og andre protokoller enn HTTP(S) avvises.
 */
function parseHttpRedirectTarget(target: string, base: string): URL | undefined {
	try {
		const parsed = new URL(target, base);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined;
	} catch (error) {
		if (error instanceof TypeError) {
			return undefined;
		}
		throw error;
	}
}