// @vitest-environment happy-dom
/** The page loader of the generated client entry (#245). */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createPageLoader, type SplitRoute } from '../client';

function setup() {
    const chunks: Record<string, { resolve: (m: any) => void; reject: (e: Error) => void; calls: number }> = {};
    const page = (path: string): SplitRoute => {
        const chunk: (typeof chunks)[string] = (chunks[path] = { resolve: () => {}, reject: () => {}, calls: 0 });
        return {
            path, split: true, meta: { title: path },
            component: () => new Promise<any>((resolve, reject) => { chunk.calls++; chunk.resolve = resolve; chunk.reject = reject; }),
        };
    };
    const routes: SplitRoute[] = [page('/a'), page('/b'), { path: '/eager', component: () => null, meta: {} }];
    const registered: Record<string, unknown> = {};
    const pages = createPageLoader(routes, (path, component) => { registered[path] = component; });

    let emit!: (to: string, from: string, state: unknown) => void;
    const history = pages.history({
        listen: (listener) => { emit = listener; return () => {}; },
        createHref: (path) => '/base' + path,
    });
    let guard!: (to: { fullPath: string }) => boolean | Promise<boolean>;
    pages.install({
        resolve: (path) => ({ matched: routes.filter((r) => r.path === path.split(/[?#]/)[0].replace(/(.)\/$/, '$1')) }),
        beforeResolve: (g) => { guard = g; },
    });
    const shown: string[] = [];
    history.listen((to) => shown.push(to));
    return { chunks, routes, registered, pages, history, shown, guard: (path: string) => guard({ fullPath: path }), go: async (path: string) => guard({ fullPath: path }), pop: (to: string) => emit(to, '', null) };
}
const flush = () => new Promise((resolve) => setTimeout(resolve));
afterEach(() => vi.restoreAllMocks());

describe('createPageLoader', () => {
    it('holds a navigation until the page is there, and loads it once', async () => {
        const t = setup();
        const done = vi.fn();
        const first = t.go('/a/?q=1#h').then(done);
        await flush();
        expect(done).not.toHaveBeenCalled();
        t.chunks['/a'].resolve({ default: 'Page A', headings: [{ id: 'h' }] });
        await first;
        expect(done).toHaveBeenCalledWith(true);
        expect(t.registered).toEqual({ '/a': 'Page A' });
        expect(t.routes[0].meta).toEqual({ title: '/a', headings: [{ id: 'h' }] });
        expect(await t.go('/a')).toBe(true);
        expect(t.chunks['/a'].calls).toBe(1);
    });

    it('lets pages that need no chunk through at once', async () => {
        const t = setup();
        expect(await t.go('/eager')).toBe(true);
        expect(await t.go('/unknown')).toBe(true);
        t.pop('/eager');
        expect(t.shown).toEqual(['/eager']); // synchronous: the router relies on it
    });

    it('answers without a promise when there is nothing to load (#247)', async () => {
        const t = setup();
        expect(t.guard('/eager')).toBe(true);
        const first = t.guard('/a');
        expect(first).toBeInstanceOf(Promise);
        t.chunks['/a'].resolve({ default: 'A' });
        await first;
        expect(t.guard('/a')).toBe(true);
    });

    it('shows only the latest of several navigations', async () => {
        const t = setup();
        const slow = t.go('/a');
        const quick = t.go('/b');
        t.chunks['/b'].resolve({ default: 'B' });
        expect(await quick).toBe(true);
        t.chunks['/a'].resolve({ default: 'A' });
        expect(await slow).toBe(false);
    });

    it('holds Back and Forward too, and drops the one that was overtaken', async () => {
        const t = setup();
        t.pop('/a');
        t.pop('/b');
        expect(t.shown).toEqual([]);
        t.chunks['/b'].resolve({ default: 'B' });
        t.chunks['/a'].resolve({ default: 'A' });
        await flush();
        expect(t.shown).toEqual(['/b']);
    });

    it('tells every listener on the history, and stops when asked', async () => {
        const t = setup();
        const second: string[] = [];
        const stop = t.history.listen((to) => second.push(to));
        t.pop('/a');
        t.chunks['/a'].resolve({ default: 'A' });
        await flush();
        expect([t.shown, second]).toEqual([['/a'], ['/a']]);
        stop();
        t.pop('/eager');
        expect([t.shown, second]).toEqual([['/a', '/eager'], ['/a']]);
    });

    it('turns a click into a page load when the chunk is gone, and may try again', async () => {
        const t = setup();
        const assign = vi.spyOn(location, 'assign').mockImplementation(() => {});
        const failed = t.go('/a?x');
        t.chunks['/a'].reject(new Error('404'));
        expect(await failed).toBe(false);
        expect(assign).toHaveBeenCalledWith('/base/a?x');
        void t.go('/a');
        expect(t.chunks['/a'].calls).toBe(2);
    });

    it('reloads on Back when the chunk is gone: the URL is already the new one', async () => {
        const t = setup();
        const reload = vi.spyOn(location, 'reload').mockImplementation(() => {});
        t.pop('/a');
        t.chunks['/a'].reject(new Error('404'));
        await flush();
        expect(reload).toHaveBeenCalledOnce();
        expect(t.shown).toEqual([]);
    });

    it("prefetches the chunk of the site's own links, quietly", async () => {
        const t = setup();
        t.pages.prefetch('https://elsewhere.example/base/a');
        t.pages.prefetch('/outside/a');
        expect(t.chunks['/a'].calls).toBe(0);
        t.pages.prefetch('/base/a');
        expect(t.chunks['/a'].calls).toBe(1);
        t.chunks['/a'].reject(new Error('offline'));
        await flush();
    });

    it('load() rejects when the opened page cannot be loaded', async () => {
        const t = setup();
        const load = t.pages.load('/a');
        t.chunks['/a'].reject(new Error('404'));
        await expect(load).rejects.toThrow('404');
        await expect(t.pages.load('/eager')).resolves.toBeUndefined();
    });
});
