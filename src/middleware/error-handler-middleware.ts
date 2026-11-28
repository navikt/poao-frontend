import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger.js';
import { CALL_ID, CONSUMER_ID } from "./tracingMiddleware.js";

export const errorHandlerMiddleware = () => {
	return handleError;
};

function getResponseStatus(error: unknown): number {
	if (typeof error !== 'object' || error === null) {
		return 500;
	}
	// HTTP-feil bruker status/statusCode. SDK-feltet code er bare diagnostikk.
	const status = [
		'status' in error ? error.status : undefined,
		'statusCode' in error ? error.statusCode : undefined
	].find(value => typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600);
	return typeof status === 'number' && status < 500 ? status : 500;
}

export const handleError = (err: unknown, req: Request, res: Response, next: NextFunction) => {
	const errorCode = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'number'
		? err.code
		: undefined;
	// Stier og upstream-feilmeldinger kan inneholde personopplysninger eller hemmeligheter.
	logger.error({
		message: 'Unhandled request error',
		errorCode,
		callId: req.headers[CALL_ID],
		consumerId: req.headers[CONSUMER_ID]
	});
	if (res.headersSent) {
		// Express må avslutte responsen uten at standardloggingen får upstream-detaljer.
		next(new Error('Unhandled request error'));
		return;
	}
	res.sendStatus(getResponseStatus(err));
}
