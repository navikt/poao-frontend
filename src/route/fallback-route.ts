import { BaseConfig, FallbackStrategy } from '../config/base-config.js';
import { isRequestingFile } from '../utils/utils.js';
import { join } from 'path';
import { Request, Response, NextFunction } from 'express';
import { injectDecoratorServerSide } from "@navikt/nav-dekoratoren-moduler/ssr/index.js";
import { JsonConfig } from "../config/app-config-resolver.js";
import DekoratorConfig = JsonConfig.DekoratorConfig;

export function fallbackRoute(baseConfig: BaseConfig, dekorator?: DekoratorConfig) {
	return (req: Request, res: Response, next: NextFunction) => {
		// If the user is requesting a file such as /path/to/img.png then we should always return 404 if the file does not exist
		if (baseConfig.fallbackStrategy === FallbackStrategy.NONE || isRequestingFile(req.path)) {
			res.sendStatus(404);
		} else if (baseConfig.fallbackStrategy === FallbackStrategy.REDIRECT_TO_ROOT) {
			res.redirect(baseConfig.contextPath);
		} else if (baseConfig.fallbackStrategy === FallbackStrategy.SERVE_INDEX_HTML) {
			if (dekorator) {
				// Bruk de samme dekoratørparameterne for lokal index.html som for GCS.
				const { env, ...params } = dekorator;

                injectDecoratorServerSide({
					env,
					filePath: join(baseConfig.serveFromPath, "index.html"),
					params
				})
					.then((html) => {
						res.send(html);
					})
					// Send feilen til Express-feilhandleren, ellers blir forespørselen stående uten svar.
					.catch(next)
			} else {
				res.sendFile(join(baseConfig.serveFromPath, 'index.html'));
			}
		} else {
			throw new Error('Unsupported strategy ' + baseConfig.fallbackStrategy);
		}
	}
}
