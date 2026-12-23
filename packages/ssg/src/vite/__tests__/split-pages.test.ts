import { describe, it, expect } from 'vitest';
import { injectPageAssets, splitPagesPlugin } from '../split-pages';

const chunk = (fileName: string, moduleIds: string[], imports: string[] = [], css: string[] = []) => ({
    type: 'chunk', fileName, moduleIds, imports, viteMetadata: { importedCss: new Set(css) },
});

describe('split pages', () => {
    const plugin = splitPagesPlugin(new Map());
    const bundle = {
        a: chunk('assets/entry.js', ['entry'], ['assets/shared.js'], ['assets/entry.css']),
        b: chunk('assets/page.js', ['C:\\site\\page.mdx?x'], ['assets/shared.js', 'assets/part.js'], ['assets/page.css']),
        c: chunk('assets/part.js', ['part'], ['assets/page.js'], ['assets/part.css']), // a cycle
        d: chunk('assets/shared.js', ['shared']),
        e: { type: 'asset', fileName: 'x.png' },
    };
    (plugin.generateBundle as any)({}, bundle);

    it("finds a page's chunks and styles, dependencies first", () => {
        expect(plugin.api.assetsOf('C:/site/page.mdx')).toEqual({
            js: ['assets/page.js', 'assets/shared.js', 'assets/part.js'],
            css: ['assets/part.css', 'assets/page.css'],
        });
        expect(plugin.api.assetsOf('/other.mdx')).toBeUndefined();
    });

    it.each(['/docs/', '/docs'])('links them under the base %s, without repeating the template', (base) => {
        const html = '<head><link rel="modulepreload" href="/docs/assets/shared.js"></head><body></head></body>';
        const out = injectPageAssets(html, plugin.api.assetsOf('C:/site/page.mdx'), base);
        expect(out.split('assets/shared.js')).toHaveLength(2);
        expect(out).toContain('<link rel="stylesheet" crossorigin href="/docs/assets/part.css">\n<link rel="stylesheet" crossorigin href="/docs/assets/page.css">');
        expect(out).toContain('<link rel="modulepreload" crossorigin href="/docs/assets/page.js">');
        expect(out.indexOf('page.js')).toBeLessThan(out.indexOf('</head>'));
    });

    it('leaves the HTML alone without assets or a head', () => {
        expect(injectPageAssets('<head></head>', undefined, '/')).toBe('<head></head>');
        expect(injectPageAssets('<p>', { js: ['a.js'], css: [] }, '/')).toBe('<p>');
    });
});
