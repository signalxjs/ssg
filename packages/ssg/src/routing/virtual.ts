/**
 * Virtual module generator for routes
 *
 * Generates the virtual:ssg-routes module that exports all routes
 * for use by the router.
 */

import type { SSGRoute, SSGConfig } from '../types';
import path from 'node:path';
import { scanPages } from './scanner';

/**
 * Virtual module ID for SSG routes
 */
export const VIRTUAL_ROUTES_ID = 'virtual:ssg-routes';
export const RESOLVED_VIRTUAL_ROUTES_ID = '\0' + VIRTUAL_ROUTES_ID;

/**
 * Normalize file path to use forward slashes (for ES module imports)
 */
function normalizePath(filePath: string): string {
    return filePath.replace(/\\/g, '/');
}

/**
 * Fallback layout for a route: its collection's `layout` when the route
 * lives under a collection path that sets one (#51), else the config
 * default. Frontmatter/`export const layout` always wins at runtime.
 */
function fallbackLayout(routePath: string, config: SSGConfig): string {
    let best: { layout: string; length: number } | undefined;
    for (const collection of Object.values(config.collections ?? {})) {
        if (!collection.layout) continue;
        const prefix = collection.path.replace(/\/+$/, '');
        if (routePath === prefix || routePath.startsWith(prefix + '/')) {
            // Longest matching prefix wins — nested collections (/docs/api
            // inside /docs) must pick the most specific layout.
            if (!best || prefix.length > best.length) {
                best = { layout: collection.layout, length: prefix.length };
            }
        }
    }
    return best?.layout ?? config.defaultLayout ?? 'default';
}

/**
 * Generate the virtual routes module code
 */
/**
 * Root-relative posix source path embedded into route meta (#60/#65) — what
 * edit-this-page links append to `site.editBase`. Empty when root is unknown.
 */
function sourceFileEntry(route: SSGRoute, root?: string): string {
    if (!root) return '';
    const rel = path.relative(root, route.file).replace(/\\/g, '/');
    // Outside root — or, on Windows, a different drive (path.relative then
    // returns an absolute path): never leak machine-local paths into meta.
    if (rel.startsWith('..') || path.isAbsolute(rel)) return '';
    return `, sourceFile: ${JSON.stringify(rel)}`;
}

export function generateRoutesModule(routes: SSGRoute[], config: SSGConfig, root?: string): string {
    const imports: string[] = [];
    const routeDefinitions: string[] = [];

    for (let i = 0; i < routes.length; i++) {
        const route = routes[i];
        const componentName = `Page${i}`;
        const metaName = `meta${i}`;
        const normalizedFile = normalizePath(route.file);

        // Import the full module to access both default export and named exports
        imports.push(`import * as ${componentName}Module from '${normalizedFile}';`);

        // Build meta from module exports with safe access (avoid Rollup warnings)
        // For TSX pages, meta is a named export
        // For MDX pages, frontmatter might be attached to the default export
        // Also include headings for table of contents (exported by MDX plugin)
        imports.push(
            `const ${metaName} = { ...('meta' in ${componentName}Module ? ${componentName}Module.meta : ${componentName}Module.default?.frontmatter || ${JSON.stringify(route.meta || {})}), headings: 'headings' in ${componentName}Module ? ${componentName}Module.headings : []${sourceFileEntry(route, root)} };`
        );
        imports.push(
            `const ${componentName} = ${componentName}Module.default || ${componentName}Module;`
        );

        routeDefinitions.push(`
    {
        path: '${route.path}',
        name: '${route.name}',
        file: '${normalizedFile}',
        component: ${componentName},
        meta: ${metaName},
        layout: ${metaName}.layout || '${fallbackLayout(route.path, config)}',
        getStaticPaths: import.meta.env.SSR && 'getStaticPaths' in ${componentName}Module ? ${componentName}Module.getStaticPaths : undefined,
    }`);
    }

    return `
${imports.join('\n')}

const routes = [${routeDefinitions.join(',')}
];

export default routes;
`;
}

/**
 * Whether a value survives being written into a module as JSON: plain data all
 * the way down. A Date, a function or a component does not.
 */
function isPlainData(value: unknown): boolean {
    if (value === null || value === undefined) return true;
    if (typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.every((item) => item !== undefined && isPlainData(item));
    const proto = Object.getPrototypeOf(value);
    return (proto === Object.prototype || proto === null) && Object.values(value).every(isPlainData);
}

/**
 * Generate the routes module of the production client build: each page is its
 * own chunk, loaded when it is opened (#245).
 *
 * `metas` holds each route's meta as the SSR bundle evaluated it, so meta that
 * a `.tsx` page computes is right here too. A route whose meta is missing or
 * is not plain data is imported statically, as every page used to be.
 *
 * `headings` stay in the page's chunk: only the open page needs them, and the
 * page loader puts them on the route's meta when it arrives.
 */
export function generateSplitRoutesModule(
    routes: SSGRoute[],
    config: SSGConfig,
    metas: ReadonlyMap<string, unknown>,
    root?: string
): string {
    const splitable = (route: SSGRoute): boolean => {
        const meta = metas.get(route.path);
        if (!meta || typeof meta !== 'object') return false;
        const { headings: _headings, ...rest } = meta as Record<string, unknown>;
        return isPlainData(rest);
    };
    const staticRoutes = routes.filter((route) => !splitable(route));
    const splitRoutes = routes.filter(splitable).map((route) => {
        const { headings: _headings, ...meta } = metas.get(route.path) as Record<string, unknown>;
        return `
    {
        path: ${JSON.stringify(route.path)},
        name: ${JSON.stringify(route.name)},
        component: () => import(${JSON.stringify(normalizePath(route.file))}),
        split: true,
        meta: ${JSON.stringify(meta)},
        layout: ${JSON.stringify(meta.layout || fallbackLayout(route.path, config))},
    }`;
    });

    return `${generateRoutesModule(staticRoutes, config, root).replace('const routes = [', 'const staticRoutes = [').replace('export default routes;\n', '')}
const routes = [...staticRoutes, ${splitRoutes.join(',')}
];

export default routes;
`;
}

/**
 * Generate lazy-loading routes module (for development with HMR)
 */
export function generateLazyRoutesModule(routes: SSGRoute[], config: SSGConfig, root?: string): string {
    const imports: string[] = [];
    const routeDefinitions: string[] = [];

    for (let i = 0; i < routes.length; i++) {
        const route = routes[i];
        const componentName = `Page${i}`;
        const metaName = `meta${i}`;
        const normalizedFile = normalizePath(route.file);

        // Import the module to read meta/frontmatter for layout resolution
        imports.push(`import * as ${componentName}Module from '${normalizedFile}';`);
        // Build meta with safe access to avoid Rollup warnings about missing exports
        imports.push(
            `const ${metaName} = { ...('meta' in ${componentName}Module ? ${componentName}Module.meta : ${componentName}Module.default?.frontmatter || ${JSON.stringify(route.meta || {})}), headings: 'headings' in ${componentName}Module ? ${componentName}Module.headings : []${sourceFileEntry(route, root)} };`
        );

        routeDefinitions.push(`
    {
        path: '${route.path}',
        name: '${route.name}',
        file: '${normalizedFile}',
        component: () => import('${normalizedFile}'),
        meta: ${metaName},
        layout: ${metaName}.layout || '${fallbackLayout(route.path, config)}',
    }`);
    }

    return `
${imports.join('\n')}

const routes = [${routeDefinitions.join(',')}
];

export default routes;
`;
}

/**
 * Create a module loader for routes
 */
export async function loadRoutesModule(
    config: SSGConfig,
    root: string
): Promise<{ routes: SSGRoute[]; code: string }> {
    const routes = await scanPages(config, root);
    const code = generateRoutesModule(routes, config, root);

    return { routes, code };
}
