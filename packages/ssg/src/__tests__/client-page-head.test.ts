// @vitest-environment happy-dom
/** Title, head tags and announcement after a client navigation (#200). */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { createPageHead, type PageHeadLocation, type PageHeadOptions } from '../client';

const PAGES: Record<string, string> = {
    '/a/': `<title>A · Site</title><meta name="description" content="about a"><meta property="og:title" content="A">
        <link rel="canonical" href="https://x.example/a/"><script type="application/ld+json">{"name":"site"}</script><script type="application/ld+json">{"name":"a"}</script>`,
    '/b/': `<title>B · Site</title><meta name="description" content="about b"><meta name="robots" content="noindex">
        <link rel="canonical" href="https://x.example/b/"><script type="application/ld+json">{"name":"site"}</script>`,
};
const html = (head: string) => `<!doctype html><html lang="en"><head><meta name="viewport" content="v"><meta name="theme-color" content="static">${head}</head><body><title>not this</title></body></html>`;

let uninstall: () => void;
function setup(options: PageHeadOptions = {}, start = '/a/') {
    document.head.innerHTML = `<meta name="viewport" content="v"><meta name="theme-color" content="changed by a script">${PAGES[start]}`;
    let guard!: () => boolean;
    let hook!: (to: PageHeadLocation, from: PageHeadLocation | null) => void;
    const head = createPageHead(options);
    // The router's own listener comes after: Back shows the page from there.
    let onPop = () => {};
    const popstate = () => onPop();
    window.addEventListener('popstate', popstate);
    const remove = head.install({
        beforeResolve: (g) => { guard = g; return () => {}; },
        afterEach: (h) => { hook = h; return () => {}; },
    });
    uninstall = () => { remove(); window.removeEventListener('popstate', popstate); };
    let at: PageHeadLocation = { path: start };
    return {
        /** What the router does: guards, render (`page`), hooks. */
        go(path: string, page: () => void = () => {}, title?: string) {
            guard();
            page();
            const from = at;
            at = { path, meta: { title } };
            hook(at, from);
        },
        /** Back or Forward: no guard, everything inside the event. */
        pop(path: string) {
            onPop = () => {
                const from = at;
                at = { path };
                hook(at, from);
            };
            window.dispatchEvent(new PopStateEvent('popstate'));
        },
        first: () => hook(at, null),
    };
}
const region = () => document.querySelector('[aria-live]')?.textContent;
const content = (selector: string) => [...document.head.querySelectorAll(selector)].map((el) => el.getAttribute('content') ?? el.getAttribute('href') ?? el.textContent);

let fetched: ReturnType<typeof vi.fn>;
beforeEach(() => {
    vi.useFakeTimers();
    fetched = vi.fn(async (url: string) => {
        const page = PAGES[new URL(url).pathname.replace('/base', '')];
        if (!page) throw new TypeError('offline');
        return new Response(html(page), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    });
    vi.stubGlobal('fetch', fetched);
});
afterEach(() => {
    uninstall();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('createPageHead', () => {
    it("takes the page's own tags from its HTML and leaves the site's alone", async () => {
        const t = setup();
        const siteData = document.head.querySelector('script');
        t.go('/b/');
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('B · Site');
        expect(content('meta[name=description]')).toEqual(['about b']);
        expect(content('link[rel=canonical]')).toEqual(['https://x.example/b/']);
        expect(content('meta[name=robots]')).toEqual(['noindex']);
        expect(content('meta[property="og:title"]')).toEqual([]);
        expect(content('script')).toEqual(['{"name":"site"}']);
        expect(document.head.querySelector('script')).toBe(siteData); // the same tag stays
        expect(content('meta[name=theme-color]')).toEqual(['changed by a script']);
        expect(content('meta[name=viewport]')).toEqual(['v']);

        t.go('/a/');
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('A · Site');
        expect(content('meta[name=robots]')).toEqual([]);
        expect(content('script')).toEqual(['{"name":"site"}', '{"name":"a"}']);
    });

    it('announces the new page, and only that', async () => {
        const t = setup();
        t.first();
        await vi.advanceTimersByTimeAsync(200);
        expect(fetched).not.toHaveBeenCalled();
        expect(region()).toBeUndefined();
        t.go('/b/');
        await vi.advanceTimersByTimeAsync(200);
        expect(region()).toBe('B · Site');
        t.go('/b'); // a hash or query: the path stays
        expect(fetched).toHaveBeenCalledTimes(1);
        t.go('/a/');
        await vi.advanceTimersByTimeAsync(200);
        expect(region()).toBe('A · Site');
    });

    it('leaves what the page sets itself', async () => {
        const t = setup();
        const own = document.createElement('meta');
        own.name = 'description';
        own.content = 'from useHead';
        own.setAttribute('data-sigx-head', '1');
        t.go('/b/', () => {
            document.title = 'Set by the page';
            document.head.querySelector('meta[name=description]')!.remove(); // as useHead does
            document.head.append(own);
        });
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('Set by the page');
        expect(content('meta[name=description]')).toEqual(['from useHead']);
        expect(region()).toBe('Set by the page');

        own.remove(); // the page goes away, its title stays behind
        t.go('/a/');
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('A · Site');
        expect(content('meta[name=description]')).toEqual(['about a']);
    });

    it('remembers the title for Back and Forward, which no guard sees', async () => {
        const t = setup();
        t.go('/b/');
        await vi.advanceTimersByTimeAsync(200);
        t.pop('/a/');
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('A · Site');
        document.title = 'Set by the page';
        t.pop('/b/');
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('B · Site');
    });

    it('applies only the latest of several navigations', async () => {
        const slow: Array<(r: Response) => void> = [];
        fetched.mockImplementationOnce(() => new Promise<Response>((resolve) => slow.push(resolve)));
        const t = setup();
        t.go('/b/');
        t.go('/a/');
        await vi.advanceTimersByTimeAsync(200);
        slow[0](new Response(html(PAGES['/b/']), { headers: { 'content-type': 'text/html' } }));
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('A · Site');
        expect(region()).toBe('A · Site');
        expect((fetched.mock.calls[0][1] as RequestInit).signal!.aborted).toBe(true);
    });

    it("falls back to the title in the page's meta, then to the site's", async () => {
        const t = setup({ siteTitle: 'Site' });
        t.go('/offline/', undefined, 'Offline');
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('Offline');
        expect(region()).toBe('Offline');
        t.go('/other/');
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('Site');
    });

    it('fetches below the base, and nothing in the dev server', async () => {
        const t = setup({ base: '/base/' });
        t.go('/b/');
        await vi.advanceTimersByTimeAsync(200);
        expect(fetched.mock.calls[0][0]).toBe(location.origin + '/base/b/');
        expect(document.title).toBe('B · Site');
        uninstall();
        const dev = setup({ prerendered: false });
        dev.go('/b/', undefined, 'B');
        await vi.advanceTimersByTimeAsync(200);
        expect(fetched).toHaveBeenCalledTimes(1);
        expect(document.title).toBe('B');
    });

    it('reads tags only from the site itself', async () => {
        const t = setup();
        t.go('//other.example/x/', undefined, 'X');
        await vi.advanceTimersByTimeAsync(200);
        expect(fetched.mock.calls[0][0]).toBe(location.origin + '//other.example/x/');
        expect(document.title).toBe('X');

        // The site's own address, but the answer came from somewhere else.
        const answer = new Response(html(PAGES['/b/']), { headers: { 'content-type': 'text/html' } });
        Object.defineProperty(answer, 'url', { value: 'https://other.example/b/' });
        fetched.mockResolvedValueOnce(answer);
        t.go('/b/', undefined, 'B');
        await vi.advanceTimersByTimeAsync(200);
        expect(document.title).toBe('B');
        expect(content('meta[name=description]')).toEqual(['about a']);
        expect(region()).toBe('B');
    });
});
