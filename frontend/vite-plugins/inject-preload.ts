// SPDX-License-Identifier: AGPL-3.0-only
import { IndexHtmlTransformContext, Plugin } from "vite";
// eslint-disable-next-line import/no-unresolved
import UnpluginInjectPreload from "unplugin-inject-preload/vite";
import { basename } from "node:path";
export function injectPreload(): Plugin {
  const base = UnpluginInjectPreload({
    files: [
      {
        // Only the app's own stylesheet (the `monkeytype` html entry). The
        // `standalone.css` bundle belongs to the static 404/policy pages and
        // is never used by the SPA, so preloading it in index.html triggers a
        // "preloaded but not used" console warning.
        outputMatch: /css\/monkeytype\..*\.css$/,
        attributes: {
          as: "style",
          type: "text/css",
          rel: "preload",
          crossorigin: true,
        },
      },
      {
        outputMatch: /.*\.woff2$/,
        attributes: {
          as: "font",
          type: "font/woff2",
          rel: "preload",
          crossorigin: true,
        },
      },
    ],
    injectTo: "head-prepend",
  }) as {
    name: string;
    vite: {
      transformIndexHtml: {
        handler: (html: string, ctx: IndexHtmlTransformContext) => string;
      };
    };
  };

  return {
    name: base.name,
    ...base.vite,
    transformIndexHtml(html, ctx) {
      //only add preload to the index.html file
      if (basename(ctx.filename) !== "index.html") {
        return html;
      }
      return base.vite.transformIndexHtml.handler(html, ctx);
    },
  };
}
