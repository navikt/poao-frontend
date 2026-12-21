import { JsonConfig } from "./app-config-resolver.js";
import DekoratorConfig = JsonConfig.DekoratorConfig;
import {logger} from "../utils/logger.js";

export const resolveDekoratorConfig = (dekoratorConfig: JsonConfig.DekoratorConfig | undefined): JsonConfig.DekoratorConfig | undefined => {
    if (!dekoratorConfig) return undefined
    validateDekoratorConfig(dekoratorConfig);
    return {
        // Behold POAOs eksisterende standardverdier for apper som ikke setter disse feltene.
        simple: valueOrDefault(dekoratorConfig.simple, true),
        chatbot: valueOrDefault(dekoratorConfig.chatbot, false),
        env: dekoratorConfig.env,
        // Utelatte parametere sendes ikke videre, slik at dekoratørens standardverdier gjelder.
        ...(dekoratorConfig.context !== undefined && { context: dekoratorConfig.context }),
        ...(dekoratorConfig.simpleFooter !== undefined && { simpleFooter: dekoratorConfig.simpleFooter }),
        ...(dekoratorConfig.shareScreen !== undefined && { shareScreen: dekoratorConfig.shareScreen }),
        ...(dekoratorConfig.level !== undefined && { level: dekoratorConfig.level }),
        ...(dekoratorConfig.logoutWarning !== undefined && { logoutWarning: dekoratorConfig.logoutWarning })
    }
};

const isValidOptional = (value: unknown, allowed: readonly unknown[]) =>
    value === undefined || allowed.includes(value);

const validateDekoratorConfig = (config: Partial<JsonConfig.DekoratorConfig>) => {
    if (!['prod', 'dev'].includes(config.env ?? ''))
        throw new Error(`The field 'env' must be either prod or dev: ${JSON.stringify(config)}`);

    if (!isValidOptional(config.context, ['privatperson', 'arbeidsgiver', 'samarbeidspartner']))
        throw new Error("The field 'context' must be privatperson, arbeidsgiver or samarbeidspartner");

    if (!isValidOptional(config.level, ['Level3', 'Level4']))
        throw new Error("The field 'level' must be Level3 or Level4");

    for (const field of ['simpleFooter', 'shareScreen', 'logoutWarning'] as const) {
        if (!isValidOptional(config[field], [true, false]))
            throw new Error(`The field '${field}' must be a boolean`);
    }
}

const valueOrDefault = <T>(value: T | undefined | null, defaultValue: T) => {
    if (value === undefined || value === null) return defaultValue
    return value
}

export const logDekoratorConfig = (config: DekoratorConfig | undefined) => {
    if (!config) {
        logger.info(`Dekorator config: none ${config}`)
    }
    logger.info(
        `Dekorator config: env=${config?.env} simple=${config?.simple} chatbot=${config?.chatbot}`
    );
}
