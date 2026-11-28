import { Request } from "express";

// Sjekker elleve sifre, ikke om fødselsnummerets kontrollsifre er gyldige.
const has11Digits = (pathPart: string | undefined) => pathPart?.length === 11 && /^[0-9]{11}$/.test(pathPart)
export const getFnrFromPath = (req: Pick<Request, 'path'>) => {
    const pathParts = req.path.split("/")
        .filter(pathPart => pathPart !== "")
    const firstMatch = pathParts[0]
    return has11Digits(firstMatch) ? firstMatch : undefined
}

/**
 * Lager et redirectmål på samme origin ved å fjerne det første FNR-segmentet.
 * Beholder mount-stien, URL-kodingen og den opprinnelige queryen.
 *
 * @param req Express-request med mount-relativ path, baseUrl og originalUrl.
 * @param fnr Elleve sifre som må være det første ikke-tomme segmentet i path.
 * @returns Redirectmålet, eller undefined hvis FNR ikke matcher eller målet er utrygt.
 */
export const getPathWithoutFnr = (
    req: Pick<Request, 'path'> & Partial<Pick<Request, 'baseUrl' | 'originalUrl'>>,
    fnr: string
): string | undefined => {
    // Fjern bare FNR når det matcher det første ikke-tomme stisegmentet.
    // Ellers kan vi kutte bort gyldige rutesegmenter foran et FNR lenger inne i stien.
    if (getFnrFromPath(req) !== fnr) {
        return undefined;
    }

    // Behold stien etter FNR-et, eller bruk rotstien '/' hvis det ikke er flere segmenter.
    const pathWithoutFnr = req.path.slice(req.path.indexOf(fnr) + fnr.length) || '/';

    // Express fjerner mount-stien fra req.path. baseUrl gjenoppretter den, mens originalUrl bevarer queryen.
    const originalUrl = req.originalUrl ?? '';
    const queryIndex = originalUrl.indexOf('?');
    const query = queryIndex >= 0 ? originalUrl.slice(queryIndex) : '';
    const target = `${req.baseUrl || ''}${pathWithoutFnr}${query}`;

    return isSafeRedirectTarget(pathWithoutFnr, target) ? target : undefined;
}

/**
 * Sjekker at stien er trygg og at redirectmålet holder seg på samme origin.
 * Avviser ugyldig prosentkoding, innledende '//', backslash og kontrolltegn.
 * Dekoder stien for å oppdage URL-kodede skråstreker, backslash og kontrolltegn.
 * Selve redirectmålet beholder den opprinnelige URL-kodingen.
 *
 * @param path URL-kodet sti etter at FNR er fjernet, uten mount-sti og query.
 * @param target Komplett redirectmål med mount-sti og eventuell query.
 * @returns true hvis stien er trygg og målet løses til samme origin mot en fast referanse-URL.
 */
function isSafeRedirectTarget(path: string, target: string): boolean {
    // Dekod stien for å oppdage URL-kodede skråstreker, backslash og kontrolltegn.
    // Selve redirectmålet beholder den opprinnelige URL-kodingen.
    let decodedPath: string;
    try {
        decodedPath = decodeURIComponent(path);
    } catch (error) {
        if (error instanceof URIError) {
            return false;
        }
        throw error;
    }

    // Doble skråstreker kan gi ekstern redirect; backslash og kontrolltegn kan endre URL-tolkingen.
    if (
        !decodedPath.startsWith('/')
        || decodedPath.startsWith('//')
        || decodedPath.includes('\\')
        || /[\u0000-\u001f\u007f]/.test(decodedPath)
    ) {
        return false;
    }

    // Fast origin unngår at Host-headeren påvirker sikkerhetskontrollen.
    const origin = 'https://frontend.invalid';
    return new URL(target, origin).origin === origin;
}
