// SPDX-License-Identifier: AGPL-3.0-only
import { Plugin } from "vite";

// Build-time CSP nonce injection.
//
// The Content-Security-Policy itself is delivered as an nginx RESPONSE HEADER
// (deploy/nginx/security-headers.conf + docker/frontend/nginx.conf), NOT a
// build-time <meta> tag. The header uses a per-request nonce alongside 'self':
//
//     script-src 'self' 'nonce-<per-request>' https://www.googletagmanager.com
//
// Why headers, not a <meta> hash CSP: an edge that injects scripts (Cloudflare
// "JavaScript Detections", …) emits inline scripts whose body changes per
// request — no static hash can ever cover them, so the self-hashing <meta>
// approach white-screened the page the moment such a script appeared. Cloudflare
// PARSES a nonce-based header CSP and stamps the same nonce onto the inline
// script it injects, so it executes; same-origin externals it injects (its
// /cdn-cgi/ scripts) are covered by `'self'`. The header deliberately does NOT
// use 'strict-dynamic' (it would disable `'self'` and block those /cdn-cgi/
// scripts — e.g. Email Obfuscation's email-decode.min.js).
//
// This plugin's only job at build time is to stamp the placeholder
// `**CSP_NONCE**` onto every <script> (inline AND src) and every
// <link rel="modulepreload">. nginx replaces it with the per-request nonce via
// `sub_filter` (see the nginx configs). Inline scripts REQUIRE the nonce
// (`'self'` never covers inline); the same-origin bundle + modulepreloads are
// already covered by `'self'` but get the nonce too — harmless (a script may
// match any source), and future-proof if 'strict-dynamic' is ever added for a
// full GTM container.
//
// Ordering: registered AFTER `ViteMinifyPlugin()` as a `transformIndexHtml`
// POST hook so the minifier (also post) can't strip the freshly-added
// attribute. Build-only: in dev there is no nginx and no CSP, exactly as
// before, so the unsubstituted placeholder never ships.

// The literal nginx `sub_filter` replaces with the per-request nonce. The `**`
// makes it inert in dev (no CSP enforced) and trivially greppable.
const NONCE_PLACEHOLDER = "**CSP_NONCE**";
const NONCE_ATTR = ` nonce="${NONCE_PLACEHOLDER}"`;

export function contentSecurityPolicy(): Plugin {
  return {
    name: "content-security-policy",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        return (
          html
            // Every <script> opening tag (inline scripts, the module bundle,
            // and the standalone-page scripts). `(\s|>)` keeps the boundary so
            // `<script>` and `<script type=…>` both match without mangling.
            .replace(/<script(\s|>)/gi, `<script${NONCE_ATTR}$1`)
            // modulepreload hints — governed by script-src, so under
            // 'strict-dynamic' they need the nonce or the browser drops the
            // preload (non-fatal, but noisy and loses the prefetch win).
            .replace(
              /<link\s+rel="modulepreload"/gi,
              `<link${NONCE_ATTR} rel="modulepreload"`,
            )
        );
      },
    },
  };
}
