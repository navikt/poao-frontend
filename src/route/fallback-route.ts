import { BaseConfig, FallbackStrategy } from '../config/base-config.js';
import { isRequestingFile } from '../utils/utils.js';
import { asyncMiddleware } from '../utils/express-utils.js';
import { join } from 'path';
import { RequestHandler } from 'express';
import { injectDecoratorServerSide } from "@navikt/nav-dekoratoren-moduler/ssr/index.js";
import { JsonConfig } from "../config/app-config-resolver.js";
import DekoratorConfig = JsonConfig.DekoratorConfig;

/**
 * Serverer index.html med valgfri dekorator, uavhengig av fallback-strategien.
 * Feil under rendering håndteres av applikasjonens felles feilhandler.
 */
export function indexHtmlRoute(baseConfig: BaseConfig, dekorator?: DekoratorConfig): RequestHandler {
	return asyncMiddleware(async (_req, res) => {
		const filePath = join(baseConfig.serveFromPath, 'index.html');
		if (dekorator) {
			const html = await injectDecoratorServerSide({
				env: dekorator.env,
				filePath,
				params: {
					simple: dekorator.simple,
					chatbot: dekorator.chatbot
				}
			});
			res.send(html);
		} else {
			res.sendFile(filePath);
		}
	});
}

/**
 * Håndterer forespørsler som ikke treffes av rutene eller den statiske filserveringen.
 * Filstier med kjent filtype og strategien NONE gir 404.
 * REDIRECT_TO_ROOT sender klienten til applikasjonens context path,
 * mens SERVE_INDEX_HTML serverer inngangssiden.
 *
 * @param baseConfig Fallback-strategi, context path og katalog for lokale filer.
 * @param dekorator Valgfrie dekoratorinnstillinger når index.html skal serveres.
 */
export function fallbackRoute(baseConfig: BaseConfig, dekorator?: DekoratorConfig): RequestHandler {
	const serveIndexHtml = indexHtmlRoute(baseConfig, dekorator);
	return (req, res, next) => {
		// If the user is requesting a file such as /path/to/img.png then we should always return 404 if the file does not exist
		if (baseConfig.fallbackStrategy === FallbackStrategy.NONE || isRequestingFile(req.path)) {
			res.sendStatus(404);
			return;
		} else if (baseConfig.fallbackStrategy === FallbackStrategy.REDIRECT_TO_ROOT) {
			res.redirect(baseConfig.contextPath);
			return;
		} else if (baseConfig.fallbackStrategy === FallbackStrategy.SERVE_INDEX_HTML) {
			return serveIndexHtml(req, res, next);
		} else {
			throw new Error('Unsupported strategy ' + baseConfig.fallbackStrategy);
		}
	}
}
