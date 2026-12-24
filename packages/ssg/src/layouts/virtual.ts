/**
 * Virtual module generator for layouts
 *
 * Generates the virtual:generated-layouts module that provides
 * layout components and the setupLayouts function.
 * 
 * IMPORTANT: Layouts are designed to persist across navigation.
 * Instead of wrapping each route with a layout component (which causes
 * full re-renders on navigation), we use a shared LayoutRouter component
 * that maintains the layout and only updates the page content reactively.
 */

import type { SSGConfig, SSGRoute } from '../types';
import type { LayoutInfo } from './resolver';
import { discoverLayouts } from './resolver';

// Note: The generated virtual module imports component from sigx

/**
 * Virtual module ID for generated layouts
 */
export const VIRTUAL_LAYOUTS_ID = 'virtual:generated-layouts';
export const RESOLVED_VIRTUAL_LAYOUTS_ID = '\0virtual:generated-layouts';

/**
 * Normalize file path to use forward slashes (for ES module imports)
 */
function normalizePath(filePath: string): string {
    return filePath.replace(/\\/g, '/');
}

/**
 * Generate the virtual layouts module code
 */
export function generateLayoutsModule(layouts: LayoutInfo[], config: SSGConfig): string {
    const imports: string[] = [];
    const layoutEntries: string[] = [];

    for (let i = 0; i < layouts.length; i++) {
        const layout = layouts[i];
        const importName = `Layout${i}`;

        // Handle theme vs local layouts differently
        if (layout.source === 'local') {
            const normalizedFile = normalizePath(layout.file);
            imports.push(`import ${importName} from '${normalizedFile}';`);
        } else {
            // Theme layout - import from theme package
            imports.push(`import { layouts as themeLayouts${i} } from '${layout.source}';`);
            imports.push(`const ${importName} = themeLayouts${i}['${layout.name}'];`);
        }

        layoutEntries.push(`    '${layout.name}': ${importName}.default || ${importName}`);
    }

    return `
import { component, signal, jsx } from 'sigx';
import { useRoute } from '@sigx/router';
${imports.join('\n')}

/**
 * All available layouts
 */
export const layouts = {
${layoutEntries.join(',\n')}
};

/**
 * Default layout name
 */
export const defaultLayout = '${config.defaultLayout || 'default'}';

/**
 * Site-wide config, embedded at generation time so layouts/themes can render
 * branding (title, nav, logo, repo, …) without hardcoding it (#60).
 */
const __site = ${JSON.stringify(config.site ?? {})};

/**
 * getStaticPaths props, registered per route path (#73). The server entry
 * registers them before rendering; the client entry registers the payload
 * embedded in the built HTML before hydrating. Keyed by path so concurrent
 * SSR renders sharing this module never cross-contaminate.
 */
const __pagePropsByPath = Object.create(null);

function normalizePropsPath(path) {
    if (!path) return '/';
    // Strip query/hash (render() may receive a full URL) and any trailing slash.
    const bare = path.split(/[?#]/)[0];
    return bare && bare !== '/' ? bare.replace(/\\/+$/, '') : '/';
}

export function setPageProps(path, props) {
    __pagePropsByPath[normalizePropsPath(path)] = props || {};
}

function getPageProps(path) {
    return __pagePropsByPath[normalizePropsPath(path)] ?? {};
}

/**
 * Components of split pages (#245), registered per route pattern by the client
 * entry's page loader once the page's chunk has arrived.
 */
const __loadedPages = Object.create(null);

export function setPageComponent(routePattern, component) {
    __loadedPages[routePattern] = component;
}

/**
 * Check if a component is marked as lazy (created by lazy())
 */
function isMarkedLazy(component) {
    return component && component.__lazy === true;
}

/**
 * Check if a value is a Promise/thenable
 */
function isPromise(value) {
    return value && typeof value.then === 'function';
}

/**
 * Track hydration state - we're hydrating if the app container has SSR content
 */
let isHydrating = typeof window !== 'undefined' && 
    document.getElementById('app')?.innerHTML?.trim().length > 0;

// After first render, we're no longer hydrating
if (typeof window !== 'undefined') {
    const markHydrationComplete = () => { isHydrating = false; };
    if ('requestIdleCallback' in window) {
        window.requestIdleCallback(markHydrationComplete);
    } else {
        setTimeout(markHydrationComplete, 0);
    }
}

/**
 * Placeholder component that preserves existing DOM during hydration.
 */
const HydrationPlaceholder = component(() => {
    return () => null;
}, { name: 'HydrationPlaceholder' });

/**
 * Layout router component that preserves layouts across navigation.
 * 
 * This component renders the current route's layout and page content reactively.
 * When navigating between routes with the same layout, only the page content
 * updates - the layout (Navbar, Sidebar, Footer) persists without re-rendering.
 */
export const LayoutRouter = component((ctx) => {
    const route = useRoute();
    
    // Track loaded lazy components to avoid reloading
    const loadedComponents = {};
    
    // The open page, if its import failed: every render would start it again (#254).
    let failedPath = null;
    
    // Track if this is the initial hydration render
    let initialRender = true;
    
    // HMR support: Listen for MDX updates and clear the component cache
    if (typeof window !== 'undefined' && import.meta.hot) {
        // Listen for sigx:mdx-hmr events dispatched by MDX files after they accept HMR
        const handleMdxHmr = (event) => {
            const { moduleId, newModule } = event.detail || {};
            
            // Clear all cached components to force reload with new module
            for (const key in loadedComponents) {
                delete loadedComponents[key];
            }
            failedPath = null;
            
            // If we have the new module directly from HMR, cache it for the matching route
            if (newModule?.default) {
                const currentPath = route.path;
                loadedComponents[currentPath] = newModule.default;
            }
            
            // Force re-render
            ctx.update();
        };
        
        window.addEventListener('sigx:mdx-hmr', handleMdxHmr);
        
        ctx.onUnmounted(() => {
            window.removeEventListener('sigx:mdx-hmr', handleMdxHmr);
        });
    }
    
    return () => {
        const matched = route.matched;
        if (!matched || matched.length === 0) return null;
        
        const match = matched[0];
        if (!match) return null;
        
        // Get layout name from route meta or use default
        const layoutName = match.layout || match.meta?.layout || defaultLayout;
        const Layout = layouts[layoutName];
        
        if (!Layout) {
            console.warn(\`Layout "\${layoutName}" not found for route \${route.path}\`);
            return null;
        }
        
        // Get the original (unwrapped) component
        const rawComponent = __loadedPages[match.path] || match.originalComponent || match.component;
        const routePath = route.path;
        // The user went elsewhere; coming back is a new try.
        if (failedPath !== routePath) failedPath = null;

        // Props every page receives: getStaticPaths props registered for
        // this path, with the matched route params last so a static-props
        // object containing a 'params' key can never clobber them (#73).
        const pageProps = { ...getPageProps(routePath), params: route.params || {} };

        // Handle lazy/dynamic import components
        if (isMarkedLazy(rawComponent) || (typeof rawComponent === 'function' && !rawComponent.__setup)) {
            // Check if already loaded
            if (loadedComponents[routePath]) {
                const PageComponent = loadedComponents[routePath];
                initialRender = false;
                return jsx(Layout, { 
                    meta: match.meta, 
                    path: routePath, 
                    site: __site,
                    key: layoutName,  // Key by layout to preserve layout across pages
                    children: PageComponent(pageProps) 
                });
            }
            
            // Tried and failed: keep the layout, start nothing.
            if (failedPath === routePath) {
                return jsx(Layout, { 
                    meta: match.meta, 
                    path: routePath, 
                    site: __site,
                    key: layoutName,
                    children: null 
                });
            }
            
            // Load the component
            const loadState = signal({ value: null, loading: true, error: null });
            let result;
            
            try {
                // Only the call tells a lazy import from a page that is a
                // plain function, such as every MDX page. For the latter this
                // is its render, so it gets the page's props.
                result = rawComponent(pageProps);
                if (isPromise(result)) {
                    result.then(module => {
                        const Component = module.default || module;
                        loadedComponents[routePath] = Component;
                        loadState.value = Component;
                        loadState.loading = false;
                    }).catch(err => {
                        // Showing the page happens in the function above, so
                        // what the page throws ends up here too.
                        const loaded = routePath in loadedComponents;
                        console.error(loaded ? 'The page threw while rendering:' : 'Failed to load component for route:', routePath, err);
                        if (!loaded && route.path === routePath) failedPath = routePath;
                        loadState.error = err;
                        loadState.loading = false;
                    });
                } else {
                    // Not a promise, use directly
                    loadedComponents[routePath] = rawComponent;
                    loadState.value = rawComponent;
                    loadState.loading = false;
                }
            } catch (err) {
                // The page itself threw: that is a render error like any
                // other, for the build to report and for onError (#252).
                if (!isMarkedLazy(rawComponent)) throw err;
                loadState.error = err;
                loadState.loading = false;
            }
            
            // During hydration, preserve existing SSR content instead of showing loading state
            if (loadState.loading) {
                if (isHydrating && initialRender) {
                    return jsx(Layout, { 
                        meta: match.meta, 
                        path: routePath, 
                        site: __site,
                        key: layoutName,
                        children: jsx(HydrationPlaceholder, {})
                    });
                }
                return jsx(Layout, { 
                    meta: match.meta, 
                    path: routePath, 
                    site: __site,
                    key: layoutName,
                    children: null 
                });
            }
            
            if (loadState.error || !loadState.value) {
                return jsx(Layout, { 
                    meta: match.meta, 
                    path: routePath, 
                    site: __site,
                    key: layoutName,
                    children: null 
                });
            }
            
            initialRender = false;
            return jsx(Layout, { 
                meta: match.meta, 
                path: routePath, 
                site: __site,
                key: layoutName,
                children: result 
            });
        }
        
        // Eager component (has __setup)
        // Check cache first for HMR-updated components
        if (loadedComponents[routePath]) {
            const PageComponent = loadedComponents[routePath];
            initialRender = false;
            return jsx(Layout, { 
                meta: match.meta, 
                path: routePath, 
                site: __site,
                key: layoutName,
                children: PageComponent(pageProps) 
            });
        }
        
        initialRender = false;
        return jsx(Layout, { 
            meta: match.meta, 
            path: routePath, 
            site: __site,
            key: layoutName,
            children: rawComponent(pageProps) 
        });
    };
}, { name: 'LayoutRouter' });

/**
 * Setup layouts for routes
 *
 * This function now simply annotates routes with their layout information.
 * The actual layout wrapping is handled by LayoutRouter, which preserves
 * layouts across navigation.
 */
export function setupLayouts(routes) {
    const availableLayoutNames = Object.keys(layouts);
    
    return routes.map(route => {
        const layoutName = route.layout || route.meta?.layout || defaultLayout;
        const Layout = layouts[layoutName];

        if (!Layout) {
            console.error(
                \`❌ SSG103: Layout "\${layoutName}" not found for route \${route.path}\\n\` +
                \`   📁 \${route.file || 'unknown'}\\n\` +
                \`   💡 Available layouts: \${availableLayoutNames.join(', ') || 'none'}\\n\` +
                \`      Create src/layouts/\${layoutName}.tsx or set a valid layout in frontmatter.\`
            );
            return route;
        }

        // Store layout info on the route, but don't wrap the component
        // LayoutRouter will handle layout rendering
        return {
            ...route,
            layout: layoutName,
            originalComponent: route.component,
            meta: {
                ...route.meta,
                layout: layoutName,
            },
        };
    });
}

export default layouts;
`;
}

/**
 * Load and generate the layouts module
 */
export async function loadLayoutsModule(
    config: SSGConfig,
    root: string
): Promise<{ layouts: LayoutInfo[]; code: string }> {
    const layouts = await discoverLayouts(config, root);
    const code = generateLayoutsModule(layouts, config);

    return { layouts, code };
}
