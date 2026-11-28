import { assert } from "../utils/assert.js";
import { logger } from "../utils/logger.js";
import { JsonConfig } from "./app-config-resolver.js";

export const DEFAULT_CORS_MAX_AGE = 7200; // 2 hours. Chrome caps out at this value
export const DEFAULT_CORS_CREDENTIALS = true;
export const DEFAULT_CORS_ALLOWED_HEADERS = undefined; // Allow all headers

export interface CorsConfig {
  origin: string | string[] | undefined;
  credentials: boolean;
  maxAge: number;
  allowedHeaders: string[] | undefined;
}

export const logCorsConfig = (config: CorsConfig): void => {
  const { origin, credentials, allowedHeaders, maxAge } = config;
  logger.info(
    `Cors config: origin=${origin} credentials=${credentials} maxAge=${maxAge} allowedHeaders=${allowedHeaders}`
  );
};

/**
 * Lager CORS-konfigurasjon med standardverdier for manglende felter.
 * Bruker ?? slik at bare null og undefined erstattes, mens false og 0 beholdes.
 */
export const resolveCorsConfig = (
  corsJsonConfig: JsonConfig.CorsConfig | undefined
): CorsConfig => {
  const config: CorsConfig = {
    origin: corsJsonConfig?.origin,
    credentials: corsJsonConfig?.credentials ?? DEFAULT_CORS_CREDENTIALS,
    maxAge: corsJsonConfig?.maxAge ?? DEFAULT_CORS_MAX_AGE,
    allowedHeaders: corsJsonConfig?.allowedHeaders ?? DEFAULT_CORS_ALLOWED_HEADERS,
  };

  return validateConfig(config);
};

/**
 * Validerer JSON-verdier som TypeScript-typene ikke kontrollerer ved runtime.
 * Krever boolske credentials og et endelig tall for maxAge.
 */
const validateConfig = (config: CorsConfig): CorsConfig => {
  assert(typeof config.credentials === 'boolean', `CORS 'credentials' must be a boolean`);
  assert(
    typeof config.maxAge === 'number' && Number.isFinite(config.maxAge),
    `CORS 'maxAge' must be a finite number`
  );
  return config;
};
