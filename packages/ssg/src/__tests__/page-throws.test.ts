/**
 * Regression coverage for signalxjs/ssg#252: an MDX page, or any page that is a
 * plain function, was built as an empty page when it threw. The generated
 * LayoutRouter calls such a page to see whether it is a lazy import, and kept
 * the page's error to itself.
 *
 * The builds need packages/ssg/dist, see example-e2e.test.ts.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sigx from 'sigx';
import { createSSRContext, renderToString } from '@sigx/server-renderer/server';
import { generateLayoutsModule } from '../layouts/virtual';

const execFileAsync = promisify(execFile);
const PKG_ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const EXAMPLE_DIR = path.resolve(PKG_ROOT, '../../examples/basic');
const ssgDistBuilt = fs.existsSync(path.join(PKG_ROOT, 'dist', 'build.js'));

/** The generated LayoutRouter, running, for one route. */
function layoutRouterFor(page: unknown, params: Record<string, string> = {}) {
    return layoutRouter({ path: '/p', params, matched: [{ path: '/p', component: page }] });
}

function layoutRouter(route: object) {
    const code = generateLayoutsModule([], { defaultLayout: 'default' })
        .replace(/^import .*$/gm, '')
        .replace(/^export default /gm, 'void ')
        .replace(/^export /gm, '')
        .replaceAll('import.meta.hot', 'undefined')
        .replace('const layouts = {', 'const layouts = { default: __Layout,');
    const Layout = sigx.component(({ slots }) => () => sigx.jsx('main', { children: slots.default?.() }));
    return new Function('component', 'signal', 'jsx', 'useRoute', '__Layout', `${code}; return LayoutRouter;`)(
        sigx.component, sigx.signal, sigx.jsx, () => route, Layout
    );
}

async function render(page: unknown, params?: Record<string, string>) {
    const errors: string[] = [];
    const app = sigx.defineApp(sigx.jsx(layoutRouterFor(page, params), {}));
    const html = await renderToString(app, createSSRContext({ onError: (e) => { errors.push(e.message); } }));
    return { html, errors };
}

describe('generated LayoutRouter — pages that are plain functions (#252)', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it('lets the error of the page through', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { html, errors } = await render(() => { throw new Error('boom'); });
        expect(errors).toEqual(['boom']);
        expect(html).toContain('<!--ssr-error');
    });

    it('calls the page once, with its props', async () => {
        const page = vi.fn((props: any) => sigx.jsx('p', { children: props.params.slug }));
        const { html, errors } = await render(page, { slug: 'first-post' });
        expect(errors).toEqual([]);
        expect(html).toContain('<p>first-post</p>');
        expect(page).toHaveBeenCalledTimes(1);
    });

    it('still keeps the layout when a lazy import fails', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { html, errors } = await render(() => Promise.reject(new Error('chunk is gone')));
        await Promise.resolve();
        expect(errors).toEqual([]);
        expect(html).toContain('<main></main>');
        expect(html).not.toContain('<!--ssr-error');
        expect(log).toHaveBeenCalledWith('Failed to load component for route:', '/p', expect.objectContaining({ message: 'chunk is gone' }));
    });
});

describe('generated LayoutRouter — a page that throws in the browser (#252)', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    /** Mounts the route and returns what reaches the app's `onError`. */
    async function mount(page: unknown, handled = true) {
        const errors: string[] = [];
        const root = document.createElement('div');
        const app = sigx.defineApp(sigx.jsx(layoutRouterFor(page), {}));
        app.config.onError = (err) => { errors.push(err.message); return handled; };
        app.mount(root);
        await new Promise((done) => setTimeout(done, 10));
        return { root, errors };
    }

    it('reports a page from the bundle to onError', async () => {
        const { errors } = await mount(() => { throw new Error('boom'); });
        expect(errors).toEqual(['boom']);
    });

    it('reports a page the dev server loaded to onError', async () => {
        const { root, errors } = await mount(() => Promise.resolve({ default: () => { throw new Error('boom'); } }));
        expect(errors).toContain('boom');
        expect(root.querySelector('main')).not.toBeNull();
    });

    it('does not call it a failed load when nobody handles the error', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { errors } = await mount(() => Promise.resolve({ default: () => { throw new Error('boom'); } }), false);
        expect(errors).toContain('boom');
        expect(log.mock.calls[0]).toEqual(['The page threw while rendering:', '/p', expect.objectContaining({ message: 'boom' })]);
    });
});

describe('generated LayoutRouter — a lazy import that fails in the browser (#254)', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it('is tried once per visit, logged, and keeps the layout', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        // Pends after 20 tries, so that a retry without end fails instead of hanging.
        let tries = 0;
        const gone = () => (++tries < 20 ? Promise.reject(new Error('chunk is gone')) : new Promise(() => {}));
        const page = () => sigx.jsx('p', { children: 'fine' });
        const route = sigx.signal({ path: '/gone', params: {}, matched: [{ path: '/gone', component: gone as unknown }] });
        const go = async (path: string, component: unknown) => {
            sigx.batch(() => { route.path = path; route.matched = [{ path, component }]; });
            await new Promise((done) => setTimeout(done, 10));
        };
        const root = document.createElement('div');
        sigx.defineApp(sigx.jsx(layoutRouter(route), {})).mount(root);
        await new Promise((done) => setTimeout(done, 10));

        expect(tries).toBe(1);
        expect(root.querySelector('main')?.textContent).toBe('');
        expect(log.mock.calls).toEqual([
            ['Failed to load component for route:', '/gone', expect.objectContaining({ message: 'chunk is gone' })],
        ]);

        await go('/fine', page);
        expect(root.querySelector('main')?.textContent).toBe('fine');
        await go('/gone', gone);
        expect(tries).toBe(2);
    });
});

describe.skipIf(!ssgDistBuilt)('a build with pages that throw (#252)', () => {
    // Inside the example, so that sigx and vite resolve; `.tmp/` is ignored by git.
    const root = path.join(EXAMPLE_DIR, '.tmp', 'page-throws');

    async function buildSite(pages: Record<string, string>) {
        fs.rmSync(root, { recursive: true, force: true });
        const files: Record<string, string> = {
            'package.json': '{"name":"page-throws","private":true,"type":"module"}',
            'build.mjs': "import { build } from '@sigx/ssg/build';\nawait build({});\n",
            'src/layouts/default.tsx':
                "import { component } from 'sigx';\nexport default component(({ slots }) => () => <main>{slots.default?.()}</main>);\n",
        };
        for (const [name, code] of Object.entries(pages)) files[`src/pages/${name}`] = code;
        for (const [name, code] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
            fs.writeFileSync(path.join(root, name), code);
        }
        fs.copyFileSync(path.join(EXAMPLE_DIR, 'vite.config.ts'), path.join(root, 'vite.config.ts'));
        const { NODE_ENV: _nodeEnv, ...env } = process.env;
        try {
            const { stdout, stderr } = await execFileAsync(process.execPath, ['build.mjs'], { cwd: root, timeout: 180_000, env });
            return { ok: true, log: stdout + stderr };
        } catch (err) {
            const { stdout, stderr } = err as { stdout: string; stderr: string };
            return { ok: false, log: stdout + stderr };
        }
    }

    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    it('fails and names every page with its error', async () => {
        const { ok, log } = await buildSite({
            'index.mdx': '# Fine\n',
            'variable.mdx': '# T\n\nText {missingName} here.\n',
            'component.mdx': '# T\n\n<Mispelled />\n',
            'function.tsx': "export default () => { throw new Error('boom in a function'); };\n",
            'setup.tsx': "import { component } from 'sigx';\nexport default component(() => () => { throw new Error('boom in a component'); });\n",
        });
        expect(ok).toBe(false);
        expect(log).toContain('4 page(s) failed to render');
        expect(log).toMatch(/- \/variable: .*missingName/);
        expect(log).toMatch(/- \/component: .*Mispelled/);
        expect(log).toContain('- /function: boom in a function');
        expect(log).toContain('- /setup: boom in a component');
    }, 200_000);

    it('gives a function page its route params', async () => {
        const { ok, log } = await buildSite({
            'index.mdx': '# Fine\n',
            '[slug].tsx':
                "export const getStaticPaths = () => [{ params: { slug: 'first-post' } }];\n" +
                'export default ({ params }: { params: { slug: string } }) => <h1>{params.slug}</h1>;\n',
        });
        expect(log).not.toContain('❌');
        expect(ok).toBe(true);
        expect(fs.readFileSync(path.join(root, 'dist/first-post/index.html'), 'utf-8')).toContain('<h1>first-post</h1>');
    }, 200_000);
});
