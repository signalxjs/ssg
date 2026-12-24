/**
 * SSG Client Runtime
 *
 * Client-side utilities for SSG sites:
 * - Hydration plugin
 * - Route prefetching
 * - Client-side navigation
 */

export { ssrClientPlugin } from '@sigx/server-renderer/client';

// Trailing-slash policy — shared with the canonical/sitemap URL builders so
// SPA navigation lands on the same URL a hard load is 301'd to (#163). `url.ts`
// is pure and dependency-free, so it bundles cleanly into the client.
import { normalizePagePath, type TrailingSlash } from './url';

// Package-manager command parsing/translation — public API (#63). Pure and
// dependency-free; the same functions the build-time switcher uses.
import { DEFAULT_PM, PMS, type Pm } from './mdx/package-manager';
export {
    parse as parsePackageManagerCommand,
    render as renderPackageManagerCommand,
    translate as translatePackageManagerCommand,
    PMS as PACKAGE_MANAGERS,
    DEFAULT_PM as DEFAULT_PACKAGE_MANAGER,
} from './mdx/package-manager';
export type { Pm, Parsed as ParsedPackageManagerCommand } from './mdx/package-manager';

/**
 * Prefetch a route's assets
 */
export function prefetch(path: string): void {
    // Create a link element for prefetching
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = path;
    document.head.appendChild(link);
}

/**
 * Setup prefetch on link hover
 *
 * `load` replaces the default, which prefetches the target's HTML document:
 * the generated client entry passes the page loader's `prefetch`, because a
 * click there needs the page's chunk and not its document.
 */
export function setupPrefetch(options: { delay?: number; load?: (href: string) => void } = {}): void {
    const { delay = 100, load = prefetch } = options;
    const prefetched = new Set<string>();

    document.addEventListener('mouseover', (event) => {
        const target = event.target as HTMLElement;
        const anchor = target.closest('a');

        if (!anchor) return;

        const href = anchor.getAttribute('href');
        if (!href || href.startsWith('http') || href.startsWith('#')) return;
        if (prefetched.has(href)) return;

        // Delay prefetch slightly to avoid unnecessary requests
        const timeoutId = setTimeout(() => {
            prefetched.add(href);
            load(href);
        }, delay);

        anchor.addEventListener(
            'mouseleave',
            () => clearTimeout(timeoutId),
            { once: true }
        );
    });
}

/**
 * Check if the page was statically generated
 */
export function isStaticPage(): boolean {
    return !document.documentElement.hasAttribute('data-ssr');
}

/**
 * Get initial state embedded in the page
 */
export function getInitialState<T = Record<string, unknown>>(): T | null {
    const script = document.getElementById('__SSG_STATE__');
    if (!script) return null;

    try {
        return JSON.parse(script.textContent || '');
    } catch {
        return null;
    }
}

// ============================================================================
// Split pages (#245)
// ============================================================================

/** A route of `virtual:ssg-routes`, as far as the page loader reads it. */
export interface SplitRoute {
    path: string;
    component: unknown;
    /** Set when `component` is a function that imports the page's chunk. */
    split?: boolean;
    meta?: Record<string, unknown>;
}

/** The slices of the router and its history the page loader needs. */
export interface PageLoaderRouter {
    resolve(path: string): { matched: ReadonlyArray<{ path: string }> };
    beforeResolve(guard: (to: { fullPath: string }) => boolean | Promise<boolean>): unknown;
}
type HistoryListener<S> = (to: string, from: string, state: S) => void;
export interface PageLoaderHistory<S = any> {
    listen(listener: HistoryListener<S>): () => unknown;
    createHref(path: string): string;
}

export interface PageLoader {
    /** Wrap the router's history, so Back and Forward wait for the page too. */
    history<H extends PageLoaderHistory>(history: H): H;
    /** Attach to the router: from here on, a navigation waits for its page. */
    install(router: PageLoaderRouter): void;
    /** Load the page a path leads to. Resolves at once when it is there. */
    load(path: string): Promise<void>;
    /** Load a link's page ahead of the click; failures are ignored. */
    prefetch(href: string): void;
}

/**
 * Loads a page's chunk before the router shows it.
 *
 * The previous page stays until the next one has arrived, and only the latest
 * of several quick navigations is shown. A chunk that cannot be loaded, as
 * after a deploy that removed it, turns the navigation into a normal page load.
 */
export function createPageLoader(
    routes: readonly SplitRoute[],
    register: (routePattern: string, component: unknown) => void
): PageLoader {
    const byPattern = new Map(routes.filter((route) => route.split).map((route) => [route.path, route]));
    const loading = new Map<string, Promise<void>>();
    let router: PageLoaderRouter | undefined;
    let base: PageLoaderHistory | undefined;
    let latest = 0;

    /** The pending load for a path, or undefined when its page is there. */
    function pending(path: string): Promise<void> | undefined {
        const pattern = router?.resolve(path).matched.at(-1)?.path;
        const route = pattern === undefined ? undefined : byPattern.get(pattern);
        if (!route) return undefined;
        let promise = loading.get(route.path);
        if (!promise) {
            promise = (route.component as () => Promise<Record<string, unknown>>)().then(
                (module) => {
                    // The router hands out this very meta object, so whoever
                    // reads the route's meta sees the headings.
                    (route.meta ??= {}).headings = module.headings ?? [];
                    register(route.path, module.default || module);
                    byPattern.delete(route.path);
                },
                (error) => {
                    loading.delete(route.path); // a later try may succeed
                    throw error;
                }
            );
            loading.set(route.path, promise);
        }
        return promise;
    }

    return {
        history(history) {
            base = history;
            // One subscription for all listeners, so an event counts once: an
            // app can listen on the router's history as well.
            const listeners = new Set<HistoryListener<any>>();
            history.listen((to, from, state) => {
                const id = ++latest;
                const page = pending(to);
                const emit = (): void => listeners.forEach((listener) => listener(to, from, state));
                // Nothing to wait for: stay synchronous, the router relies on
                // it for its own push and replace.
                if (!page) return emit();
                page.then(
                    () => {
                        if (id === latest) emit();
                    },
                    () => location.reload() // the URL has changed already
                );
            });
            history.listen = (listener: HistoryListener<any>) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            };
            return history;
        },
        install(target) {
            router = target;
            target.beforeResolve((to) => {
                const id = ++latest;
                const page = pending(to.fullPath);
                // Nothing to wait for: answer at once. The first navigation of
                // every visit is one of these, and core warns in development
                // about a guard that returns a Promise.
                if (!page) return true;
                return page.then(
                    () => id === latest,
                    () => {
                        if (id === latest) location.assign(base?.createHref(to.fullPath) ?? to.fullPath);
                        return false;
                    }
                );
            });
        },
        load: async (path) => pending(path),
        prefetch(href) {
            const url = new URL(href, location.href);
            if (url.origin !== location.origin) return;
            const root = base?.createHref('/').replace(/\/$/, '') ?? '';
            if (!url.pathname.startsWith(root + '/')) return;
            pending(url.pathname.slice(root.length))?.catch(() => {});
        },
    };
}

// ============================================================================
// Head tags and announcement on client navigation (#200)
// ============================================================================

/** The slice of the router the page head needs. */
export interface PageHeadRouter {
    beforeResolve(guard: () => boolean): () => void;
    afterEach(hook: (to: PageHeadLocation, from: PageHeadLocation | null) => void): () => void;
}
export interface PageHeadLocation {
    path: string;
    meta?: { title?: unknown };
}

export interface PageHeadOptions {
    /** The site's base path (same value as the router's history base). @default '/' */
    base?: string;
    /** The site's title, for a page that has none. */
    siteTitle?: string;
    /**
     * Whether each page exists as an HTML file, as in a build. The dev server
     * has none, so only the title changes there, to the one in the page's meta.
     * @default true
     */
    prerendered?: boolean;
}

export interface PageHead {
    /** Attach to the router: from here on, a navigation updates the head. Returns an uninstall function. */
    install(router: PageHeadRouter): () => void;
}

/** The tags that describe the page, not the site, the theme or the viewport. */
const PAGE_TAGS = [
    'title',
    'link[rel="canonical" i]',
    'link[rel="alternate" i]',
    'link[rel="prev" i]',
    'link[rel="next" i]',
    'meta[name="description" i]',
    'meta[name="keywords" i]',
    'meta[name="robots" i]',
    'meta[name="author" i]',
    'meta[name^="twitter:" i]',
    'meta[property^="og:" i]',
    'meta[property^="article:" i]',
    'script[type="application/ld+json" i]',
].join(',');

const samePage = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

/** What a tag is about: two tags with the same key say the same thing. */
function tagKey(el: Element): string {
    const name = el.getAttribute('name') ?? el.getAttribute('property') ?? el.getAttribute('rel') ?? '';
    return `${el.localName}:${name.toLowerCase()}`;
}

/**
 * Give the document's head the page tags of `next`. Tags that are the same
 * stay in place. What `useHead` has set (`data-sigx-head`) wins and stays.
 */
function applyPageTags(next: Document, setTitle: boolean): void {
    const wanted = new Map<string, Element>();
    for (const el of next.head.querySelectorAll(PAGE_TAGS)) {
        if (el.localName !== 'title') wanted.set(el.outerHTML, el);
    }
    const own = new Set<string>();
    for (const el of document.head.querySelectorAll(PAGE_TAGS)) {
        if (el.localName === 'title') continue;
        if (el.hasAttribute('data-sigx-head')) own.add(tagKey(el));
        else if (!wanted.delete(el.outerHTML)) el.remove();
    }
    for (const el of wanted.values()) {
        if (!own.has(tagKey(el))) document.head.append(document.importNode(el, true));
    }
    if (setTitle && next.title) document.title = next.title;
}

/**
 * After a client navigation, give the document the new page's title and the
 * other head tags that describe it, and tell screen readers about the new page.
 *
 * The tags come from the page's own HTML file, so they are the ones a full
 * load shows, with everything `hooks.transformHtml` did to them. If the file
 * can't be fetched, the title falls back to the one in the page's meta. A title
 * the page sets itself, with `useHead` for example, is left alone.
 *
 * Create it before the router: it has to see Back and Forward first, to know
 * the title from before the new page rendered. Wired automatically into the
 * generated client entry; call it yourself in custom entries.
 */
export function createPageHead(options: PageHeadOptions = {}): PageHead {
    if (typeof document === 'undefined') return { install: () => () => {} };

    const base = (options.base ?? '/').replace(/\/+$/, '');
    let titleBefore = document.title;
    let request: AbortController | undefined;
    let region: HTMLElement | undefined;

    // Both run before the router shows the page: the guard for a click, the
    // listener for Back and Forward. Listeners on window run in the order they
    // were added (Chromium ignores the capture flag there), so this one is added
    // here, before the router exists.
    const remember = (): boolean => {
        titleBefore = document.title;
        return true;
    };
    window.addEventListener('popstate', remember);

    const announce = (): void => {
        if (!region) {
            region = document.createElement('div');
            region.setAttribute('aria-live', 'assertive');
            region.setAttribute('data-ssg-announcer', '');
            region.style.cssText =
                'position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap';
            document.body.append(region);
        }
        region.textContent = '';
        // A region has to be in the page, and its text has to change, for a
        // screen reader to read it. The delay gives it time to notice.
        const { signal } = request!;
        setTimeout(() => {
            if (!signal.aborted) region!.textContent = document.title;
        }, 100);
    };

    return {
        install(router) {
            const removeGuard = router.beforeResolve(remember);
            const removeHook = router.afterEach((to, from) => {
                // The first page has its tags already. Another hash or query is the same page.
                if (!from || samePage(to.path, from.path)) return;
                request?.abort();
                const { signal } = (request = new AbortController());
                const before = titleBefore;
                const untouched = (): boolean => document.title === before;

                const page = options.prerendered === false
                    ? Promise.reject(new Error('not prerendered'))
                    // With the origin: a path that starts with `//` would name another host.
                    : fetch(location.origin + base + to.path, { signal, headers: { accept: 'text/html' } }).then((response) => {
                          // These tags go into the document, so only from the site itself.
                          if (response.url && new URL(response.url).origin !== location.origin) throw new Error('redirected away');
                          // A 404 page has a head of its own, so the status doesn't matter.
                          if (!response.headers.get('content-type')?.includes('html')) throw new Error('not a page');
                          return response.text();
                      });
                page.then(
                    (html) => {
                        if (signal.aborted) return;
                        const end = html.search(/<\/head\s*>/i);
                        applyPageTags(new DOMParser().parseFromString(html.slice(0, end < 0 ? undefined : end), 'text/html'), untouched());
                        announce();
                    },
                    () => {
                        if (signal.aborted) return;
                        const title = typeof to.meta?.title === 'string' && to.meta.title ? to.meta.title : options.siteTitle;
                        if (title && untouched()) document.title = title;
                        announce();
                    }
                );
            });

            return () => {
                removeGuard();
                removeHook();
                window.removeEventListener('popstate', remember);
                request?.abort();
                region?.remove();
            };
        },
    };
}

// ============================================================================
// SPA navigation for internal anchors (#35)
// ============================================================================

/** The slice of the router installSpaNavigation needs. */
export interface SpaNavigationRouter {
    push(path: string): unknown;
}

export interface SpaNavigationOptions {
    /**
     * The site's base path (same value as the router's history base). Anchor
     * hrefs carry the base on subpath deploys; it is stripped before push.
     * @default '/'
     */
    base?: string;

    /**
     * Trailing-slash policy to normalise the pushed path to, matching the
     * site's `trailingSlash` config (#163). Without this, a click pushes the
     * anchor's pathname verbatim — usually slash-less — while a hard load is
     * 301'd to the canonical form, so the same page ends up with two URLs.
     * Paths whose last segment looks like a file (a dotted extension
     * containing a letter, e.g. `/sitemap.xml`, `/font.woff2`) are pushed
     * verbatim — appending a slash to those 404s. Version segments like
     * `/v1.0` are still normalised.
     * @default 'always'
     */
    trailingSlash?: TrailingSlash;
}

/**
 * Route same-origin internal anchor clicks through the router instead of
 * full page reloads (#35). MDX content links compile to bare `<a>` elements
 * and `@sigx/router` only wires its own RouterLink component — without this,
 * every content/layout link is an MPA navigation.
 *
 * One delegated listener on `document`; the browser keeps handling:
 * - modified clicks (ctrl/meta/shift/alt, non-primary buttons)
 * - clicks something else already handled (`defaultPrevented` — RouterLink)
 * - external origins, `mailto:`/`tel:` etc.
 * - `target` (other than `_self`), `download`, and `data-no-spa` anchors
 *   (the attribute opts out the anchor or any ancestor container)
 * - pure-hash and same-page `#hash` links (native scroll)
 *
 * The pushed path is normalised to the configured `trailingSlash` policy so
 * SPA-navigated URLs match the hard-load / 301 canonical form (#163).
 *
 * Returns an uninstall function. Wired automatically into the generated
 * client entry; call it yourself in custom entries.
 */
export function installSpaNavigation(
    router: SpaNavigationRouter,
    options: SpaNavigationOptions = {}
): () => void {
    if (typeof document === 'undefined') return () => {};

    const base = options.base && options.base !== '/' ? options.base.replace(/\/+$/, '') : '';
    const trailingSlash: TrailingSlash = options.trailingSlash ?? 'always';

    const onClick = (event: MouseEvent) => {
        if (event.defaultPrevented || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

        const anchor = (event.target as Element | null)?.closest?.('a');
        if (!anchor) return;

        const href = anchor.getAttribute('href');
        if (!href || href.startsWith('#')) return;
        // data-no-spa opts out the anchor itself OR any ancestor container
        // (e.g. live-code preview islands rendering arbitrary example markup).
        if (anchor.hasAttribute('download') || anchor.closest('[data-no-spa]')) return;
        const target = anchor.getAttribute('target');
        if (target && target !== '_self') return;

        let url: URL;
        try {
            url = new URL(anchor.href, location.href);
        } catch {
            return;
        }
        if (url.origin !== location.origin) return; // external, mailto:, tel:, …

        // Same-document hash (same pathname AND search, only the fragment
        // differs) → let the browser scroll natively. A differing query
        // string is a real navigation and must stay intercepted.
        if (url.pathname === location.pathname && url.search === location.search && url.hash) return;

        // Strip the base at a path boundary; links outside it are not ours.
        let path = url.pathname;
        if (base) {
            if (path === base) path = '/';
            else if (path.startsWith(base + '/')) path = path.slice(base.length);
            else return;
        }

        // Normalise to the trailingSlash policy so the URL matches the
        // hard-load / 301 canonical form (#163). Skip paths whose last
        // segment looks like a file (e.g. `/sitemap.xml`, `/font.woff2`):
        // appending a slash to those 404s — mirroring Next.js/Astro. The
        // extension must contain a letter, so version segments like `/v1.0`
        // or `/docs/2.1` are still treated as routes and get normalised.
        const lastSegment = path.split('/').filter(Boolean).pop() ?? '';
        const looksLikeFile = /\.[^.]*[a-z][^.]*$/i.test(lastSegment);
        if (!looksLikeFile) {
            path = normalizePagePath(path, trailingSlash);
        }

        event.preventDefault();
        void router.push(path + url.search + url.hash);
    };

    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
}

// ============================================================================
// Package-manager switcher
// ============================================================================
//
// Shell install fences are rendered server-side (see `mdx/shiki.ts`) as a
// `.code-window-pm` window with an npm/pnpm/yarn/bun tab strip and all four
// command variants pre-rendered (non-default ones hidden inline). This client
// only flips which variant is visible and persists the choice — it never
// rewrites highlighted line text, so it can't fight framework hydration (the
// bug that broke the old docs-side DOM enhancer; see issue #40).

const PM_STORAGE_KEY = 'sigx-pm';
// Single source of truth with the parser exports (PACKAGE_MANAGERS) — typed
// as plain strings so unvalidated input can be `.includes()`-checked.
const VALID_PMS: readonly string[] = PMS;

let pmSwitcherInstalled = false;

/** Read the persisted manager, or null when unset/invalid/unavailable. */
function readStoredPm(): Pm | null {
    try {
        const v = localStorage.getItem(PM_STORAGE_KEY);
        return v && VALID_PMS.includes(v) ? (v as Pm) : null;
    } catch {
        return null;
    }
}

/** Show the chosen variant + mark its tab active in every PM window. */
function applyPm(pm: string): void {
    // setPackageManager is public API — callable where no DOM exists (SSR,
    // tests); the in-memory selection still updates, and persistence happens
    // when localStorage is available.
    if (typeof document === 'undefined' || !document) return;
    for (const win of document.querySelectorAll<HTMLElement>('.code-window-pm')) {
        if (win.dataset.pm === pm) continue; // already applied — skip redundant DOM writes
        win.dataset.pm = pm;
        for (const variant of win.querySelectorAll<HTMLElement>('[data-pm-variant]')) {
            variant.style.display = variant.dataset.pmVariant === pm ? '' : 'none';
        }
        for (const tab of win.querySelectorAll<HTMLElement>('.code-window-pm-tab')) {
            const active = tab.dataset.pm === pm;
            tab.classList.toggle('code-window-tab-active', active);
            tab.setAttribute('aria-selected', String(active));
        }
    }
}

/**
 * The active selection, shared between the switcher UI and the public API
 * (#63). Lazily seeded from localStorage; null until anything reads/sets it.
 */
let activePm: Pm | null = null;

const pmListeners = new Set<(pm: Pm) => void>();

function notifyPmChange(pm: Pm): void {
    for (const listener of pmListeners) {
        try {
            listener(pm);
        } catch (err) {
            // One bad subscriber must not block the rest (or the click/storage
            // handlers driving the notification).
            console.error('[ssg] onPackageManagerChange listener failed:', err);
        }
    }
}

/** Internal: adopt a (validated) selection — DOM, persistence, listeners. */
function adoptPm(pm: Pm, persist: boolean): void {
    activePm = pm;
    applyPm(pm);
    if (persist) {
        try {
            localStorage.setItem(PM_STORAGE_KEY, pm);
        } catch {
            /* storage unavailable — selection still applies for this session */
        }
    }
    notifyPmChange(pm);
}

/**
 * The currently selected package manager: the in-page selection, else the
 * persisted one, else the first PM window's server-rendered default, else
 * `'pnpm'` (#63).
 */
export function getPackageManager(): Pm {
    if (activePm) return activePm;
    const stored = readStoredPm();
    if (stored) {
        // Seed: the persisted choice is authoritative, so later reads stay
        // consistent without re-touching storage. The DOM/default fallbacks
        // below are NOT seeded — they're page-state snapshots, and pinning
        // them would mask a switcher window that hydrates later.
        activePm = stored;
        return stored;
    }
    const win = typeof document !== 'undefined' && document
        ? document.querySelector<HTMLElement>('.code-window-pm[data-pm]')
        : null;
    const fromDom = win?.dataset.pm;
    return fromDom && VALID_PMS.includes(fromDom) ? (fromDom as Pm) : DEFAULT_PM;
}

/**
 * Programmatically select a package manager — updates every switcher window,
 * persists the choice, and notifies subscribers (#63).
 */
export function setPackageManager(pm: Pm): void {
    if (!VALID_PMS.includes(pm)) {
        throw new TypeError(`setPackageManager: unknown package manager "${pm}" (expected ${VALID_PMS.join(' | ')})`);
    }
    adoptPm(pm, true);
}

/**
 * Subscribe to package-manager changes (tab clicks, programmatic sets,
 * cross-tab sync). Returns an unsubscribe function (#63).
 */
export function onPackageManagerChange(listener: (pm: Pm) => void): () => void {
    pmListeners.add(listener);
    return () => pmListeners.delete(listener);
}

/** Inject the minimal functional layout for the tab strip once (themeable). */
function injectPmStyles(): void {
    const id = 'sigx-pm-switcher-styles';
    if (document.getElementById(id)) return;
    const style = document.createElement('style');
    style.id = id;
    style.textContent =
        '.code-window-pm-tabs{display:inline-flex;gap:.25rem}.code-window-pm-tab{cursor:pointer}';
    document.head.appendChild(style);
}

/**
 * Mount the package-manager switcher. Idempotent and client-only; called from
 * the generated client entry after hydration (custom entries can call it
 * themselves). It registers a few page-wide listeners (a delegated click
 * handler, a `storage` listener, and a coalesced `MutationObserver`) once;
 * pages with no install fences keep these but do no visible work.
 *
 * Returns a disposer that removes the listeners and observer (useful for HMR or
 * teardown); calling it again re-enables installation.
 */
export function installPackageManagerSwitcher(): () => void {
    const noop = () => {};
    // Needs both `document` and `window` (storage events / localStorage); some
    // non-browser runtimes shim one without the other.
    if (pmSwitcherInstalled || typeof document === 'undefined' || typeof window === 'undefined') {
        return noop;
    }
    pmSwitcherInstalled = true;

    injectPmStyles();

    // Seed the shared selection so the MutationObserver never has to touch
    // localStorage on the hydration / navigation hot path. Updated on clicks,
    // programmatic sets, and cross-tab storage events.
    if (!activePm) activePm = readStoredPm();

    const sync = () => {
        if (activePm) applyPm(activePm);
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', sync, { once: true });
    } else {
        sync();
    }

    // Re-apply to windows mounted after first paint (SPA navigation, late
    // hydration). Coalesced; only `childList` is observed, so the attribute /
    // style writes `applyPm` makes don't re-trigger it. We resync only when an
    // added node actually is/contains a `.code-window-pm`, so unrelated DOM
    // churn on interactive pages stays cheap even after a manager is chosen.
    let scheduled = false;
    const addsPmWindow = (records: MutationRecord[]): boolean => {
        for (const rec of records) {
            for (const node of rec.addedNodes) {
                if (
                    node instanceof Element &&
                    (node.matches('.code-window-pm') || node.querySelector('.code-window-pm'))
                ) {
                    return true;
                }
            }
        }
        return false;
    };
    const observer = new MutationObserver((records) => {
        if (scheduled || !activePm || !addsPmWindow(records)) return;
        scheduled = true;
        queueMicrotask(() => {
            scheduled = false;
            sync();
        });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });

    // Switch on tab click — delegated, so windows added later work too.
    const onClick = (e: MouseEvent) => {
        // `e.target` can be a non-Element (e.g. a Text node); `.closest` only
        // exists on Elements, so guard before calling it.
        if (!(e.target instanceof Element)) return;
        const tab = e.target.closest<HTMLElement>('.code-window-pm-tab');
        const pm = tab?.dataset.pm;
        if (!pm || !VALID_PMS.includes(pm)) return;
        adoptPm(pm as Pm, true);
    };
    document.addEventListener('click', onClick);

    // Cross-tab / cross-page sync.
    const onStorage = (e: StorageEvent) => {
        if (e.key === PM_STORAGE_KEY && e.newValue && VALID_PMS.includes(e.newValue)) {
            adoptPm(e.newValue as Pm, false); // already persisted by the other tab
        }
    };
    window.addEventListener('storage', onStorage);

    return () => {
        observer.disconnect();
        document.removeEventListener('click', onClick);
        window.removeEventListener('storage', onStorage);
        pmSwitcherInstalled = false;
    };
}

// ---------------------------------------------------------------------------
// Client search over the build-time index (#62)
// ---------------------------------------------------------------------------

export type { SearchIndexEntry } from './types';
import type { SearchIndexEntry } from './types';

/** One ranked hit from {@link searchPages}. */
export interface SearchResult {
    /** URL path of the page (no `base` prefix). */
    path: string;
    title: string;
    /** Relevance — title matches outrank heading matches outrank body text. */
    score: number;
    /** Snippet around the first body match, when the body matched. */
    excerpt?: string;
    /** `#id` of the best matching heading, for deep links. */
    anchor?: string;
}

/**
 * Rank index entries against a query (#62). Pure and dependency-free: every
 * whitespace-separated term must match the title, a heading, the
 * description, or the body (AND semantics); title matches score highest.
 */
export function searchPages(
    entries: SearchIndexEntry[],
    query: string,
    options: { limit?: number } = {}
): SearchResult[] {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const limit = options.limit ?? 10;

    const results: SearchResult[] = [];
    for (const entry of entries) {
        const title = entry.title.toLowerCase();
        const description = (entry.description ?? '').toLowerCase();
        const text = entry.text.toLowerCase();

        let score = 0;
        let firstBodyMatch = -1;
        let everyTermMatched = true;
        // Term hits per heading — the anchor goes to the heading matching
        // the most query terms, not the first heading any term hit.
        const headingHits: number[] = entry.headings.map(() => 0);

        for (const term of terms) {
            let termScore = 0;
            if (title.includes(term)) termScore += 10;
            let termHitHeading = false;
            entry.headings.forEach((h, hi) => {
                if (h.text.toLowerCase().includes(term)) {
                    headingHits[hi]++;
                    termHitHeading = true;
                }
            });
            if (termHitHeading) termScore += 5;
            if (description.includes(term)) termScore += 3;
            const bodyIndex = text.indexOf(term);
            if (bodyIndex !== -1) {
                termScore += 1;
                if (firstBodyMatch === -1) firstBodyMatch = bodyIndex;
            }
            if (termScore === 0) {
                everyTermMatched = false;
                break;
            }
            score += termScore;
        }
        if (!everyTermMatched) continue;

        let anchor: string | undefined;
        let bestHits = 0;
        headingHits.forEach((hits, hi) => {
            if (hits > bestHits) {
                bestHits = hits;
                anchor = `#${entry.headings[hi].id}`;
            }
        });

        const result: SearchResult = { path: entry.path, title: entry.title, score };
        if (anchor) result.anchor = anchor;
        if (firstBodyMatch !== -1) {
            const start = Math.max(0, firstBodyMatch - 40);
            const end = Math.min(entry.text.length, firstBodyMatch + 120);
            result.excerpt =
                (start > 0 ? '…' : '') + entry.text.slice(start, end).trim() + (end < entry.text.length ? '…' : '');
        }
        results.push(result);
    }

    return results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
}

/**
 * Fetch the emitted `search-index.json` (#62). Pass `base` when the site is
 * deployed under a subpath, or `url` to override the location entirely.
 */
export async function loadSearchIndex(
    options: { base?: string; url?: string } = {}
): Promise<SearchIndexEntry[]> {
    const base = (options.base ?? '/').replace(/\/+$/, '');
    const url = options.url ?? `${base}/search-index.json`;
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(
            `Failed to load ${url} (HTTP ${res.status}). ` +
                `Is search enabled? Set \`search: true\` in ssg.config.ts to emit the index.`
        );
    }
    const data = (await res.json()) as { entries?: SearchIndexEntry[] };
    return data.entries ?? [];
}

// ---------------------------------------------------------------------------
// Copy-code button (#65)
// ---------------------------------------------------------------------------

let codeCopyInstalled = false;

/**
 * Wire the copy buttons shiki emits in every code-window header (#65). One
 * delegated listener; package-manager windows copy only the visible
 * variant. Returns a disposer. Safe to call on pages without code blocks.
 */
export function installCodeCopy(): () => void {
    if (codeCopyInstalled || typeof document === 'undefined') return () => {};
    codeCopyInstalled = true;

    const onClick = (e: MouseEvent) => {
        const btn = (e.target as Element | null)?.closest?.('.code-window-copy') as HTMLElement | null;
        if (!btn) return;
        const win = btn.closest('.code-window');
        if (!win) return;

        // The visible content pane: PM windows have one per manager, only
        // one of which is displayed; plain windows have exactly one.
        const panes = Array.from(win.querySelectorAll<HTMLElement>('.code-window-content'));
        const visible = panes.find((p) => p.style.display !== 'none') ?? panes[0];
        const text = visible?.textContent ?? '';

        if (!navigator.clipboard?.writeText) return;
        navigator.clipboard.writeText(text).then(
            () => {
                btn.classList.add('code-window-copy-done');
                setTimeout(() => btn.classList.remove('code-window-copy-done'), 1500);
            },
            () => {
                /* permission denied / insecure context — nothing to do */
            }
        );
    };

    document.addEventListener('click', onClick);
    return () => {
        document.removeEventListener('click', onClick);
        codeCopyInstalled = false;
    };
}
