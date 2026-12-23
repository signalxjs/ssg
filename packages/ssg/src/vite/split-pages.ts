/**
 * Split pages (#245): what the build and the SSG plugin share so that the
 * client build gives each page its own chunk.
 *
 * `build()` adds this plugin to the client build only. It carries each route's
 * evaluated meta to the SSG plugin, which writes it into the route table, and
 * afterwards knows which files each page needs.
 */

import type { Plugin } from 'vite';
import { toPosix } from './paths';

export const SPLIT_PAGES_PLUGIN = 'sigx-ssg:split-pages';

/** What the client build emitted for one page, entry chunk not included. */
export interface PageAssets {
    js: string[];
    css: string[];
}

export interface SplitPagesPlugin extends Plugin {
    api: {
        metas: ReadonlyMap<string, unknown>;
        /** Files a page source needs, valid once the client build is done. */
        assetsOf(file: string): PageAssets | undefined;
    };
}

/** The parts of an output chunk this module reads. */
interface Chunk {
    type: string;
    fileName: string;
    imports?: string[];
    moduleIds?: string[];
    viteMetadata?: { importedCss?: Set<string> };
}

const bare = (id: string): string => toPosix(id.split('?')[0]);

export function splitPagesPlugin(metas: ReadonlyMap<string, unknown>): SplitPagesPlugin {
    let chunks = new Map<string, Chunk>();
    let chunkOfModule = new Map<string, string>();
    return {
        name: SPLIT_PAGES_PLUGIN,
        generateBundle(_options, bundle) {
            chunks = new Map();
            chunkOfModule = new Map();
            for (const output of Object.values(bundle) as unknown as Chunk[]) {
                if (output.type !== 'chunk') continue;
                chunks.set(output.fileName, output);
                for (const id of output.moduleIds ?? []) chunkOfModule.set(bare(id), output.fileName);
            }
        },
        api: {
            metas,
            assetsOf(file) {
                const start = chunkOfModule.get(bare(file));
                if (!start) return undefined;
                const js = new Set<string>();
                const css = new Set<string>();
                const visit = (fileName: string): void => {
                    const chunk = chunks.get(fileName);
                    if (!chunk || js.has(fileName)) return;
                    js.add(fileName);
                    // Dependencies first: their styles come before the page's own.
                    chunk.imports?.forEach(visit);
                    chunk.viteMetadata?.importedCss?.forEach((href) => css.add(href));
                };
                visit(start);
                return { js: [...js], css: [...css] };
            },
        },
    };
}

/**
 * Link a page's own files from its HTML: the styles, which would otherwise
 * arrive with the script and leave the page unstyled until then, and the
 * chunks, so they load alongside the entry instead of after it. Files the
 * template links already are left out.
 */
export function injectPageAssets(html: string, assets: PageAssets | undefined, base: string): string {
    if (!assets) return html;
    const end = html.indexOf('</head>');
    if (end < 0) return html;
    const head = html.slice(0, end);
    // A site may write its base as '/docs'; Vite's own links have the slash.
    const root = base.replace(/\/*$/, '/');
    const link = (rel: string, file: string): string =>
        head.includes(`"${root}${file}"`) ? '' : `<link rel="${rel}" crossorigin href="${root}${file}">\n`;
    const links = assets.css.map((file) => link('stylesheet', file)).join('') +
        assets.js.map((file) => link('modulepreload', file)).join('');
    return head + links + html.slice(end);
}
