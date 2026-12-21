import { Request, Response } from 'express';
import NodeCache from 'node-cache';
import { Bucket, Storage } from '@google-cloud/storage';
import { JSDOM } from 'jsdom'
import { lookup } from 'mime-types';
import { extname } from 'node:path';
import { logger } from '../utils/logger.js';
import {
	hoursToSeconds,
	joinUrlPath,
	minutesToSeconds,
	stripPrefix
} from '../utils/utils.js';
import { FallbackStrategy } from '../config/base-config.js';
import { getFnrFromPath, getPathWithoutFnr } from "../utils/modiacontextholder/modiaContextHolderUtils.js";
import { JsonConfig } from "../config/app-config-resolver.js";
import ModiaContextHolderConfig = JsonConfig.ModiaContextHolderConfig;
import { setModiaContext } from "../utils/modiacontextholder/setModiaContext.js";
import { CALL_ID, CONSUMER_ID } from "../middleware/tracingMiddleware.js";
import { injectDecoratorServerSideDocument } from "@navikt/nav-dekoratoren-moduler/ssr/index.js";

import DekoratorConfig = JsonConfig.DekoratorConfig;

// Used to cache requests to static resources that NEVER change
const staticCache = new NodeCache({
	stdTTL: hoursToSeconds(12)
});

// Used to cache files that can change during deployment of a new version (index.html, asset-manifest.json etc...)
const volatileCache = new NodeCache({
	stdTTL: minutesToSeconds(1),
	checkperiod: 30 // seconds
});

interface GcsRouterConfig {
	bucketName: string;
	bucketContextPath?: string;
	contextPath: string;
	fallbackStrategy: FallbackStrategy;
	enableModiaContextUpdater: ModiaContextHolderConfig;
}

// All resource inside static/ are considered to be static and can be cached forever
function isStaticResource(bucketFilePath: string): boolean {
	return bucketFilePath.startsWith('static');
}

function updateCache(bucketFilePath: string, content: Buffer): void {
	if (isStaticResource(bucketFilePath)) {
		staticCache.set(bucketFilePath, content);
	} else {
		volatileCache.set(bucketFilePath, content);
	}
}

function readFromCache(bucketFilePath: string): Buffer | undefined {
	if (isStaticResource(bucketFilePath)) {
		return staticCache.get<Buffer>(bucketFilePath);
	} else {
		return volatileCache.get<Buffer>(bucketFilePath);
	}
}

function sendContent(res: Response, bucketFilePath: string, content: Buffer) {
	if (isStaticResource(bucketFilePath)) {
		res.setHeader('Cache-Control', 'public, immutable, max-age=604800'); // 1 week expiration
	}

	// Objektnøkkelen er et filnavn, ikke en URL. Et dekodet '?' skal ikke behandles som query.
	res.contentType(lookup(extname(bucketFilePath)) || 'application/octet-stream');
	res.send(content);
}

function getFileFromCacheOrBucket(bucket: Bucket, bucketFilePath: string, dekoratorConfig: DekoratorConfig | undefined): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const cachedContent = readFromCache(bucketFilePath);

		if (cachedContent) {
			resolve(cachedContent);
			return;
		}

		const file = bucket.file(bucketFilePath);

		file.download(function (err, content) {
			if (err) {
				reject(err);
			} else {
                if (dekoratorConfig && bucketFilePath.endsWith("index.html")) {
                    injectDekorator(content, dekoratorConfig)
                        .then(dekoratorInjectedHtml => {
                            updateCache(bucketFilePath, dekoratorInjectedHtml);
                            resolve(dekoratorInjectedHtml);
                        })
                        .catch(reject)
                } else {
                    updateCache(bucketFilePath, content);
                    resolve(content);
                }
			}
		});
	});
}

function defaultBucketFilePath(config: GcsRouterConfig): string {
	return stripPrefix(joinUrlPath(config.bucketContextPath || '', 'index.html'), '/');
}

/**
 * Lager objektnøkkelen fra en validert, dekodet og mount-relativ sti.
 * Express har allerede fjernet application context path, så bare bucket-prefikset legges til.
 */
function createBucketFilePath(requestPath: string, config: GcsRouterConfig): string {
	if (requestPath === '' || requestPath === '/') {
		return defaultBucketFilePath(config);
	}

	const bucketFilePath = config.bucketContextPath
		? joinUrlPath(config.bucketContextPath, requestPath)
		: requestPath;

	// Objektnøkkelen skal være relativ til bucket-prefikset.
	return stripPrefix(bucketFilePath, '/');
}

/**
 * Dekoder hvert URL-segment én gang og beholder de opprinnelige segmentgrensene.
 * Returnerer undefined for '..', kodede skilletegn, backslash eller ugyldig prosentkoding.
 */
function decodeRequestPath(requestPath: string): string | undefined {
	try {
		const segments = requestPath.split('/').map(segment => decodeURIComponent(segment));
		if (segments.some(segment => segment === '..' || segment.includes('/') || segment.includes('\\'))) {
			return undefined;
		}
		return segments.join('/');
	} catch (error) {
		if (error instanceof URIError) {
			return undefined;
		}
		throw error;
	}
}

/**
 * Bare GCS-feil med numerisk kode 404 skal utløse fallback for manglende objekter.
 * Feilmeldingen alene skiller ikke et manglende objekt fra en driftsfeil.
 */
function isMissingObject(error: unknown): boolean {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === 404;
}

/**
 * GCS-status beskriver upstream-feilen, ikke en klientfeil mot frontend.
 * Beholder numerisk kode for logging, men lar ikke status/statusCode styre HTTP-svaret.
 */
function createGcsDownloadError(error: unknown): Error {
	const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number'
		? error.code
		: undefined;
	return Object.assign(new Error('GCS object download failed', { cause: error }), { code });
}

export function gcsRoute(config: GcsRouterConfig, dekoratorConfig: DekoratorConfig | undefined) {
	const storage = new Storage();
	const bucket = storage.bucket(config.bucketName);

	return async (req: Request, res: Response) => {
		if (req.method !== 'GET') {
			// We only serve resources so only GET is allowed
			res.sendStatus(405); // Method not allowed
			return;
		}

		const requestPath = decodeRequestPath(req.path);
		if (requestPath === undefined) {
			logger.warn('Rejected GCS request containing an invalid path segment');
			res.sendStatus(400);
			return;
		}

		let bucketFilePath = createBucketFilePath(requestPath, config);
		let fileContent: Buffer;

		try {
			fileContent = await getFileFromCacheOrBucket(bucket, bucketFilePath, dekoratorConfig);
		} catch (error) {
			// Tilgangs-, nettverks- og tjenestefeil skal bli 500, ikke behandles som manglende innhold.
			if (!isMissingObject(error)) {
				throw createGcsDownloadError(error);
			}
			if (config.fallbackStrategy === FallbackStrategy.NONE || lookup(extname(bucketFilePath))) {
				logger.warn('Requested GCS object was not found');
				res.sendStatus(404);
				return;
			}
			if (config.fallbackStrategy === FallbackStrategy.REDIRECT_TO_ROOT) {
				res.redirect(config.contextPath);
				return;
			}
			if (config.fallbackStrategy !== FallbackStrategy.SERVE_INDEX_HTML) {
				throw new Error('Unsupported strategy ' + config.fallbackStrategy);
			}

			if (config.enableModiaContextUpdater) {
				const fnr = getFnrFromPath(req)
				if (fnr) {
					// Avvis utrygge redirectmål før vi endrer brukerens aktive Modia-kontekst.
					// Utrygge mål peker til en annen origin (f.eks. '//example.invalid') eller har ugyldig prosentkoding.
					// Innledende '//', backslash og kontrolltegn avvises også når tegnene er URL-kodet.
					const pathWithoutFnr = getPathWithoutFnr(req, fnr)
					if (pathWithoutFnr === undefined) {
						logger.warn('Rejected unsafe Modia redirect target');
						res.sendStatus(400);
						return;
					}
					const error = await setModiaContext(req, fnr, config.enableModiaContextUpdater)
					if (error) {
						logger.error({
							message: "Failed to set modia context" + (error.message || ''),
							callId: req.headers[CALL_ID],
							consumerId: req.headers[CONSUMER_ID]
						})
						res.sendStatus(error.status)
						return
					}

					logger.info("Redirecting after Modia context update")
					res.redirect(pathWithoutFnr);
					return
				}
			}

			bucketFilePath = defaultBucketFilePath(config);
			try {
				fileContent = await getFileFromCacheOrBucket(bucket, bucketFilePath, dekoratorConfig);
			} catch (error) {
				if (!isMissingObject(error)) {
					throw createGcsDownloadError(error);
				}
				logger.warn('GCS fallback index was not found');
				res.sendStatus(404);
				return;
			}
		}
		sendContent(res, bucketFilePath, fileContent);
	};
}

const injectDekorator = (content: Buffer<ArrayBufferLike>, config: DekoratorConfig): Promise<Buffer<ArrayBufferLike>> => {
    try {
        const dom = new JSDOM(content)
        // env velger dekoratørtjeneste; de øvrige feltene sendes som dekoratørparametere.
        const { env, ...params } = config
        return injectDecoratorServerSideDocument({
            env,
            document: dom.window.document,
            params
        })
            // Serialiser hele dokumentet for å bevare doctype, som outerHTML utelater.
            // Uten doctype kan nettleseren bruke quirks mode.
            .then(() => Buffer.from(dom.serialize()))
            .catch((e: any) => {
                logger.error({
                    message: e,
                })
                return Promise.resolve(content)
            })
    } catch (e: any) {
        logger.error({ message: `Failed to parse index.html with JSDOM: ${e.toString()}` });
        return Promise.resolve(content)
    }
}
