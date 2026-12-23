import {RequestHandler, type Request, type Response} from 'express';
import {createProxyMiddleware} from 'http-proxy-middleware';
import {logger} from '../utils/logger.js';
import {Proxy} from '../config/proxy-config.js';
import {CALL_ID, CONSUMER_ID} from "./tracingMiddleware.js";
import {normalizePathParams} from "../utils/logger.js";
import type {ClientRequest} from 'node:http';
import {AUTHORIZATION_HEADER, WONDERWALL_ID_TOKEN_HEADER} from '../utils/auth/auth-token-utils.js';

const WONDERWALL_SESSION_COOKIE = 'io.nais.wonderwall.session';

/**
 * Fjerner alle forekomster av Wonderwall-sesjonscookien fra `Cookie`-headeren.
 *
 * @param header Verdien fra den innkommende `Cookie`-headeren.
 * @returns De gjenværende cookiene, eller en tom streng hvis ingen gjenstår.
 */
const stripWonderwallSessionCookie = (header: string): string =>
    header.split(';')
        .map(cookie => cookie.trim())
        .filter(cookie => cookie && cookie.split('=', 1)[0].trim() !== WONDERWALL_SESSION_COOKIE)
        .join('; ');

/**
 * Oppretter middleware som videresender forespørsler til konfigurert backend.
 * Uten toApp fjernes tilgangs- og ID-token fra utgående HTTP- og upgrade-forespørsler.
 * Ved proxy-feil logges sporingsinformasjon og klienten får 502 uten interne feildetaljer.
 * Startede HTTP-svar og rå sockets lukkes i stedet for å få et nytt feilsvar.
 *
 * @param proxyContextPath Monteringsstien i Express, inkludert applikasjonens context path.
 * Legges til backend-URL-en når preserveFromPath er aktivert.
 * @param proxy Mål-URL og innstillinger for videresending.
 */
export const proxyMiddleware = (proxyContextPath: string, proxy: Proxy): RequestHandler => {
    const removeTokensWithoutApp = (request: ClientRequest): void => {
        if (!proxy.toApp) {
            // Uten mottaker-app skal verken opprinnelige eller scopede tokens sendes videre.
            request.removeHeader(AUTHORIZATION_HEADER);
            request.removeHeader(WONDERWALL_ID_TOKEN_HEADER);
        }
    };

    const middleware = createProxyMiddleware<Request, Response>({
        target: `${proxy.toUrl}${proxy.preserveFromPath ? proxyContextPath : ''}`,
        // logger, // Enable this to log each proxied call
        changeOrigin: true,
        on: {
            proxyReqWs: request => {
                removeTokensWithoutApp(request);
                const cookie = request.getHeader('cookie');
                if (proxy.stripWonderwallSessionCookie && (typeof cookie === 'string' || Array.isArray(cookie))) {
                    const filtered = stripWonderwallSessionCookie(Array.isArray(cookie) ? cookie.join('; ') : cookie);
                    if (filtered) {
                        request.setHeader('cookie', filtered);
                    } else {
                        request.removeHeader('cookie');
                    }
                }
            },
            error: (error, _request, _response) => {
                // Upgrade-forespørsler mangler Express-path. Fjern query fra URL-en før logging.
                const requestPath = _request.path ?? _request.url?.split('?')[0] ?? '';
                logger.error({
                    path: normalizePathParams(requestPath.replace(/\d{11}/g, '<fnr>')),
                    stack_trace: error.stack,
                    message: `onError, error=${error.message}`,
                    callId: _request.headers[CALL_ID],
                    consumerId: _request.headers[CONSUMER_ID]
                });

                // writeHead setter HTTP-status og headere. Metoden finnes på HTTP-svar, men ikke på rå sockets.
                // En socket eller et svar der headerne allerede er sendt, må lukkes uten et nytt feilsvar.
                if (!('writeHead' in _response) || _response.headersSent) {
                    _response.destroy();
                } else {
                    // Egen feilhandler erstatter standardhandleren, så vi må avslutte svaret selv.
                    _response.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8'});
                    _response.end('Bad Gateway');
                }
            }
        }
    });

    const forwardRequest: RequestHandler = (req, res, next) => {
        if (proxy.stripWonderwallSessionCookie && req.headers.cookie) {
            const filtered = stripWonderwallSessionCookie(req.headers.cookie);
            if (filtered) {
                req.headers.cookie = filtered;
            } else {
                delete req.headers.cookie;
            }
        }
        if (!proxy.toApp) {
            // Expect: 100-continue kan hoppe over proxyReq-hendelsen.
            // Fjern tokens før biblioteket oppretter den utgående HTTP-forespørselen.
            delete req.headers[AUTHORIZATION_HEADER];
            delete req.headers[WONDERWALL_ID_TOKEN_HEADER];
        }
        return middleware(req, res, next);
    };

    // Behold bibliotekets upgrade-handler selv om HTTP-forespørsler bruker wrapperen.
    return Object.assign(forwardRequest, {upgrade: middleware.upgrade});
};
