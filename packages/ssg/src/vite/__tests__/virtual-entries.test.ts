/**
 * Tests for the generated server entry (signalxjs/ssg#46): it must export
 * getStaticPathsForRoute so the build can resolve dynamic-route params from
 * the built SSR bundle instead of import()ing raw .tsx/.mdx sources.
 */

import { describe, it, expect } from 'vitest';
import { generateClientEntry, generateServerEntry } from '../virtual-entries';

describe('generateServerEntry — getStaticPathsForRoute (#46)', () => {
    const code = generateServerEntry({ base: '/' });

    it('exports render', () => {
        expect(code).toContain('export async function render(');
    });

    it('exports getStaticPathsForRoute resolving against the routes module', () => {
        expect(code).toContain('export async function getStaticPathsForRoute(');
        expect(code).toContain('getStaticPaths');
    });
});

describe('generateClientEntry — page head (#200)', () => {
    const code = generateClientEntry({ base: '/docs/', site: { title: "It's \"mine\"" } }, {
        useVirtualClient: true, useVirtualServer: true, useVirtualHtml: true,
    } as Parameters<typeof generateClientEntry>[1]);

    it('creates the page head before the router and installs it with the navigation', () => {
        const created = code.indexOf('const head = createPageHead(');
        expect(created).toBeGreaterThan(0);
        expect(created).toBeLessThan(code.indexOf('const router = createRouter('));
        expect(code.indexOf('head.install(router)')).toBeGreaterThan(code.indexOf('function startNavigation()'));
        expect(code).toContain(`createPageHead({ base: '/docs/', siteTitle: "It's \\"mine\\"", prerendered: import.meta.env.PROD })`);
    });
});
