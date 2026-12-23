/**
 * The client build's route table (#245): every page is its own chunk, its meta
 * is data, and a page whose meta can't be data is imported as before.
 */
import { describe, it, expect } from 'vitest';
import { generateSplitRoutesModule } from '../virtual';
import type { SSGRoute, SSGConfig } from '../../types';

const CONFIG: SSGConfig = { defaultLayout: 'default', collections: { docs: { path: '/docs', layout: 'docs' } } };
const route = (path: string, file: string): SSGRoute => ({ path, file, name: path.replace(/\W+/g, '-') });
const ROUTES = [route('/', '/site/index.mdx'), route('/docs/a', 'C:\\site\\docs\\a.mdx'), route('/odd', '/site/odd.tsx')];

/** Evaluate the generated table, with imports replaced by their specifier. */
function table(code: string): Array<Record<string, any>> {
    const body = code
        .replace(/import \* as (\w+) from ('[^']+');/g, "const $1 = { default: $2, meta: { from: 'module' } };")
        .replace(/import\.meta\.env\.SSR/g, 'false')
        .replace(/\bimport\(/g, 'load(')
        .replace('export default routes;', 'return routes;');
    return new Function('load', body)((file: string) => `chunk ${file}`);
}

describe('generateSplitRoutesModule', () => {
    const metas = new Map<string, unknown>([
        ['/', { title: "It's </script> \u2028 fine", headings: [{ id: 'x' }] }],
        ['/docs/a', { title: 'A', order: 1, tags: ['t'], nested: { deep: null } }],
        ['/odd', { title: 'Odd', date: new Date(0) }],
    ]);

    it('imports no page statically when its meta is data', () => {
        const code = generateSplitRoutesModule(ROUTES.slice(0, 2), CONFIG, metas);
        expect(code).not.toMatch(/^\s*import /m);
        const [home, a] = table(code);
        expect(home).toMatchObject({ path: '/', split: true, layout: 'default', meta: { title: "It's </script> \u2028 fine" } });
        expect(a).toMatchObject({ path: '/docs/a', layout: 'docs', meta: metas.get('/docs/a') as object });
        expect(a.component()).toBe('chunk C:/site/docs/a.mdx');
    });

    it('leaves headings to the page chunk', () => {
        expect(table(generateSplitRoutesModule(ROUTES, CONFIG, metas)).find((r) => r.path === '/')!.meta).not.toHaveProperty('headings');
    });

    it.each([
        ['a Date', new Date(0)],
        ['a function', () => 1],
        ['a class instance', new (class Badge {})()],
        ['NaN', NaN],
        ['a hole in a list', [undefined]],
    ])('imports a page statically when its meta holds %s', (_name, value) => {
        const routes = table(generateSplitRoutesModule(ROUTES, CONFIG, new Map([...metas, ['/odd', { value }]])));
        const odd = routes.find((r) => r.path === '/odd')!;
        expect(odd.split).toBeUndefined();
        expect(odd).toMatchObject({ component: '/site/odd.tsx', meta: { from: 'module' } });
        expect(routes.filter((r) => r.split)).toHaveLength(2);
    });

    it('imports every page statically when nothing evaluated their meta', () => {
        const routes = table(generateSplitRoutesModule(ROUTES, CONFIG, new Map()));
        expect(routes).toHaveLength(3);
        expect(routes.some((r) => r.split)).toBe(false);
    });
});
