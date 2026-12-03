import {Request} from "express";
import {AuthConfig, OboProviderType} from '../config/auth-config.js';
import {Proxy, ProxyApp} from '../config/proxy-config.js';
import {createAzureAdOnBehalfOfToken, createTokenXOnBehalfOfToken} from '../utils/auth/auth-client-utils.js';
import {createAzureAdScope, createTokenXScope} from '../utils/auth/auth-config-utils.js';
import {
    AUTHORIZATION_HEADER,
    getAccessToken,
    getExpiresInSecondWithClockSkew,
    WONDERWALL_ID_TOKEN_HEADER
} from '../utils/auth/auth-token-utils.js';
import {createTokenValidator, TokenValidator} from '../utils/auth/token-validator.js';
import {createOboTokenKey, OboTokenStore} from "../utils/auth/tokenStore/token-store.js";
import {asyncMiddleware} from '../utils/express-utils.js';
import {logger} from '../utils/logger.js';
import {CALL_ID, CONSUMER_ID} from "./tracingMiddleware.js";
import {expiresIn} from "@navikt/oasis";

interface ProxyOboMiddlewareParams {
	authConfig: Omit<AuthConfig, 'valkeyConfig'>;
	oboTokenStore: OboTokenStore;
	proxy: Proxy;
}

function createAppScope(oboProviderType: OboProviderType, app: ProxyApp): string {
	return oboProviderType == OboProviderType.TOKEN_X
        ? createTokenXScope(app)
        : createAzureAdScope(app);
}

async function getOrCreateOboToken(
	accessToken: string,
	scope: string,
	oboTokenStore: OboTokenStore,
	oboProviderType: OboProviderType,
): Promise<string> {

    const oboTokenKey = createOboTokenKey(accessToken, scope);

    const cachedToken = await oboTokenStore.getUserOboToken(oboTokenKey);
	if (cachedToken) {

		return cachedToken;
	}



    const now = new Date().getTime();

	const newOboToken = oboProviderType === OboProviderType.TOKEN_X
		? await createTokenXOnBehalfOfToken(scope, accessToken)
		: await createAzureAdOnBehalfOfToken(scope, accessToken);

	const tokenExchangeTimeMs = new Date().getTime() - now;

	logger.info({
		message: `On-behalf-of token created. application=${scope} issuer=${oboProviderType} timeTakenMs=${tokenExchangeTimeMs}`,
	});

	const expiresInSeconds = expiresIn(newOboToken);
	const expiresInSecondWithClockSkew = getExpiresInSecondWithClockSkew(expiresInSeconds);

	await oboTokenStore.setUserOboToken(oboTokenKey, expiresInSecondWithClockSkew, newOboToken);

	return newOboToken;
}

interface Error { status: number, message?: string | undefined }
export const setOBOTokenOnRequest = async (
    req: Request,
    tokenValidator: TokenValidator,
	oboTokenStore: OboTokenStore,
    oboProviderType: OboProviderType,
    scope: string
): Promise<Error | undefined> => {
	const accessToken = getAccessToken(req);

    if (!accessToken) {
		logger.warn({ message: 'Access token is missing from proxy request', callId: req.headers[CALL_ID], consumerId: req.headers[CONSUMER_ID] });
		return { status: 401 }
	}

    const isValid = await tokenValidator.isValid(accessToken);
    if (!isValid) {
		logger.error({ message: 'Access token is not valid', callId: req.headers[CALL_ID], consumerId: req.headers[CONSUMER_ID] });
		return { status: 401 }
	}

    const oboToken = await getOrCreateOboToken(
		accessToken,
		scope,
		oboTokenStore,
        oboProviderType,
	);

	req.headers[AUTHORIZATION_HEADER] = `Bearer ${oboToken}`;
	req.headers[WONDERWALL_ID_TOKEN_HEADER] = ''; // Vi trenger ikke å forwarde ID-token siden det ikke brukes
	return;
}

/**
 * Validerer brukertokenet og bytter det til et token for mottaker-appen.
 * Krever toApp. Proxyer uten mottaker-app skal registreres uten denne handleren.
 */
export function oboMiddleware(params: ProxyOboMiddlewareParams) {
	const { authConfig, proxy, oboTokenStore } = params;
	if (!proxy.toApp) {
		throw new Error('OBO middleware requires a configured toApp');
	}
	const scope = createAppScope(authConfig.oboProviderType, proxy.toApp)
    const tokenValidator = createTokenValidator(authConfig.loginProviderType);

    return asyncMiddleware(async (req, res, next) => {

        const error = await setOBOTokenOnRequest(req, tokenValidator, oboTokenStore, authConfig.oboProviderType, scope)
		if (!error) {
            next();
		} else {
			res.sendStatus(error?.status)
		}
	});
}