import { EventEmitter, once } from 'node:events';
import express from 'express';
import corsMiddleware from 'cors';
import compression from 'compression';
import { logger, registerProcessLogging } from './utils/logger.js';
import { gcsRoute } from './route/gcs-route.js';
import { helmetMiddleware } from './middleware/helmet-middleware.js';
import { redirectRoute } from './route/redirect-route.js';
import { createAppConfig, logAppConfig } from './config/app-config-resolver.js';
import { fallbackRoute } from './route/fallback-route.js';
import { pingRoute } from './route/ping-route.js';
import { errorHandlerMiddleware } from './middleware/error-handler-middleware.js';
import { frontendEnvRoute } from './route/frontend-env-route.js';
import { oboMiddleware } from './middleware/obo-middleware.js';
import { authInfoRoute } from './route/auth-info-route.js';
import { proxyMiddleware } from './middleware/proxy-middleware.js';
import { tracingMiddleware } from "./middleware/tracingMiddleware.js";
import { createTokenStore, type OboTokenStore } from "./utils/auth/tokenStore/token-store.js";
import {routeUrl as joinWithContextPath } from "./utils/utils.js";

EventEmitter.defaultMaxListeners = 30;
const app: express.Application = express();
registerProcessLogging();

// Behold lageret under oppstart slik at en avbrutt oppstart kan lukke forbindelsen.
let startupTokenStore: OboTokenStore | undefined;

async function startServer() {
	logger.info('Starting poao-frontend');
	const appConfig = createAppConfig();
	const { base, cors, gcs, auth, proxy, redirect, dekorator } = appConfig;
	logAppConfig(appConfig);

	const routeUrl = (path: string): string => {
		return joinWithContextPath({ path, contextPath: base.contextPath });
	};

	app.get('/internal/ready', pingRoute());
	app.get('/internal/alive', pingRoute());

	app.use(compression({
		filter: (req: express.Request, res: express.Response) => {
			// Don't compress server sent events.
			if (req.headers["accept"] === "text/event-stream") {
				return false;
			}
			return compression.filter(req, res);
		},
	}));

	if (cors.origin) {
		app.use(corsMiddleware({
			origin: cors.origin,
			credentials: cors.credentials,
			maxAge: cors.maxAge,
			allowedHeaders: cors.allowedHeaders
		}));
	}

	app.use(tracingMiddleware)
	app.use(helmetMiddleware(appConfig.header));
	app.use(errorHandlerMiddleware());

	if (base.enableFrontendEnv) {
		app.get(routeUrl('/env.js'), frontendEnvRoute());
	}

	redirect.redirects.forEach(redirect => {
		app.get(routeUrl(redirect.fromPath), redirectRoute({
			fromPath: redirect.fromPath,
			to: redirect.toUrl,
			preserveContextPath: redirect.preserveFromPath
		}));
	});

	if (auth) {
		app.get(routeUrl('/auth/info'), authInfoRoute(auth.loginProviderType));

		if (proxy.proxies.length > 0) {
			const oboTokenStore = createTokenStore(auth.valkeyConfig);
			startupTokenStore = oboTokenStore;
			proxy.proxies.forEach(proxy => {
				const proxyFrom = routeUrl(proxy.fromPath);
				app.use(
					proxyFrom,
					oboMiddleware({ authConfig: auth, proxy, oboTokenStore }),
					proxyMiddleware(proxyFrom, proxy)
				);
			});
			process.on('SIGTERM', async () => {
				logger.info('SIGTERM signal received: closing Valkey connection');
				await oboTokenStore.close();
				logger.info('Valkey connection closed');
			});
		}
	} else {
		proxy.proxies.forEach(proxy => {
			const proxyFrom = routeUrl(proxy.fromPath);
			app.use(
				proxyFrom,
				proxyMiddleware(proxyFrom, proxy)
			);
		});
	}

	if (gcs) {
		app.use(base.contextPath, gcsRoute({
			bucketName: gcs.bucketName,
			contextPath: base.contextPath,
			fallbackStrategy: base.fallbackStrategy,
			bucketContextPath: gcs.bucketContextPath,
			enableModiaContextUpdater: base.enableModiaContextUpdater,
		}, dekorator));
	} else {
		// For at det skal funke å injecte-dekoratøren på / og /index.html må det inn i en handler og ikke bare
		// via express.static, fant ikke noen god måte å fange opp hvilken fil som
		if (dekorator) {
			app.use(routeUrl("/"), fallbackRoute(base, dekorator))
			app.use(routeUrl("/index.html"), fallbackRoute(base, dekorator))
		}
		app.use(base.contextPath, express.static(base.serveFromPath, { cacheControl: false }));
		app.get(routeUrl('/*'), fallbackRoute(base, dekorator));
	}

	const server = app.listen(base.port);

	process.on('SIGTERM', () => {
		logger.info('SIGTERM signal received: closing HTTP server');
		server.close(() => {
			logger.info('HTTP server closed');
		});
	});

	await once(server, 'listening');
	logger.info('Server started successfully');
	startupTokenStore = undefined;
}

startServer()
	.catch(async err => {
		process.exitCode = 1;
		logger.error('Failed to start server:', err);
		const tokenStore = startupTokenStore;
		startupTokenStore = undefined;
		if (tokenStore) {
			try {
				await tokenStore.close();
			} catch {
				logger.error('Failed to close token store after startup failure');
			}
		}
	});
