import { describe, it, expect } from 'vitest';
import { getFnrFromPath, getPathWithoutFnr } from "../utils/modiacontextholder/modiaContextHolderUtils.js";

const testFnr = "12345678901"
describe('getFnrFromPath', () => {
    it('/ should not return fnr', () => {
        expect(getFnrFromPath({ path: "/" } as any)).toBe(undefined)
    })
    it('should not return fnr empty string', () => {
        expect(getFnrFromPath({ path: "" } as any)).toBe(undefined)
    })
    it(':fnr/asdf should return fnr', () => {
        expect(getFnrFromPath({ path: `${testFnr}/asdf` } as any)).toBe(testFnr)
    })
    it('/:fnr/asdf should return fnr', () => {
        expect(getFnrFromPath({ path: `/${testFnr}/asdf/asdas` } as any)).toBe(testFnr)
    })
    it('/asdf/:fnr should not return fnr', () => {
        expect(getFnrFromPath({ path: `/asdf/${testFnr}` } as any)).toBe(undefined)
    })
    it.each([
        '1234567890x',
        '1234567890 ',
        '+1234567890',
        '-1234567890',
        '1234567890',
        '123456789012',
        '12345678901\n',
        '１２３４５６７８９０１'
    ])('avviser ugyldig FNR-segment %j', segment => {
        expect(getFnrFromPath({ path: `/${segment}/next` })).toBeUndefined();
    });
});

describe('getPathWithoutFnr', () => {
    it('/:fnr/asdf should handle starting with /', () => {
        expect(getPathWithoutFnr({ path: `/${testFnr}/first/second` } as any, testFnr)).toBe("/first/second")
    })
    it('/:fnr should handle starting with /', () => {
        expect(getPathWithoutFnr({ path: `/${testFnr}` } as any, testFnr)).toBe("/")
    })
    it('beholder mount-stien og den opprinnelige kodede queryen', () => {
        expect(getPathWithoutFnr({
            path: `/${testFnr}/next%20page`,
            baseUrl: '/app',
            originalUrl: `/app/${testFnr}/next%20page?tab=1&next=%2Fa%3Fx%3D1%26y%3D2&q=%23section&q=a+b`
        }, testFnr)).toBe('/app/next%20page?tab=1&next=%2Fa%3Fx%3D1%26y%3D2&q=%23section&q=a+b');
    });

    it('beholder mount-stien ved redirect til roten', () => {
        expect(getPathWithoutFnr({
            path: `/${testFnr}`,
            baseUrl: '/app',
            originalUrl: `/app/${testFnr}?tab=1`
        }, testFnr)).toBe('/app/?tab=1');
    });

    it('fjerner bare det første FNR-segmentet', () => {
        expect(getPathWithoutFnr({
            path: `/${testFnr}/next/${testFnr}`
        }, testFnr)).toBe(`/next/${testFnr}`);
    });

    it.each([
        '//example.invalid/landing',
        '/\\example.invalid/landing',
        '/%2fexample.invalid/landing',
        '/%5cexample.invalid/landing',
        '/%09/example.invalid/landing',
        '/%ZZ'
    ])('avviser utrygg redirect-sti %s', suffix => {
        expect(getPathWithoutFnr({ path: `/${testFnr}${suffix}` }, testFnr)).toBeUndefined();
    });

    it('avviser et FNR som ikke er det første segmentet', () => {
        expect(getPathWithoutFnr({ path: `/next/${testFnr}` }, testFnr)).toBeUndefined();
    });

    it('beholder prosentkodede tegn i en trygg intern sti', () => {
        expect(getPathWithoutFnr({
            path: `/${testFnr}/next%20page/100%25`
        }, testFnr)).toBe('/next%20page/100%25');
    });
})
