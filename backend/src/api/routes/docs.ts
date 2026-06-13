// SPDX-License-Identifier: AGPL-3.0-only
import { NextFunction, Request, Response, Router } from "express";
import { isDevEnvironment } from "../../utils/misc";

const router = Router();

const root = `${__dirname}/../../../dist/static`;

// The "internal" OpenAPI spec/UI documents admin/dev/ape-key/connections
// operations. Only the redocly-filtered "public" spec should be exposed
// publicly; restrict the internal docs to dev so they aren't served to anyone
// in production (the public spec below stays available everywhere).
function devOnly(req: Request, res: Response, next: NextFunction): void {
  if (!isDevEnvironment()) {
    res.status(404).json({ message: "Not found" });
    return;
  }
  next();
}

router.use("/internal", devOnly, (req, res) => {
  setCsp(res);
  res.sendFile("api/internal.html", { root });
});

router.use("/internal.json", devOnly, (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.sendFile("api/openapi.json", { root });
});

// Self-hosted ReDoc bundle (see scripts/localize-redoc.mjs) so the docs pages
// don't fetch redoc.standalone.js from cdn.redocly.com.
router.use("/redoc.standalone.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  res.sendFile("api/redoc.standalone.js", { root });
});

router.use(["/public", "/"], (req, res) => {
  setCsp(res);
  res.sendFile("api/public.html", { root });
});

router.use("/public.json", (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.sendFile("api/public.json", { root });
});

export default router;

function setCsp(res: Response): void {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self';base-uri 'self';block-all-mixed-content;font-src 'self' data:;frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self' 'unsafe-inline'; worker-src blob: data;script-src-attr 'none';style-src 'self' 'unsafe-inline';upgrade-insecure-requests",
  );
}
