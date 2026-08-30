// sidecar + shared doc sizes for cost.json: total / per file (min p50 p90 max
// mean) / gzip, and the ratio to the served files/*.json
//   node scripts/ctx-eval/suite/sizes.mjs --dir=<built codebase dir>
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const dir = path.resolve(arg("dir"));
const idx = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
const sizes = [];
let sidecarBytes = 0;
let sidecarGzip = 0;
let fileJsonBytes = 0;
for (const n of fs.readdirSync(path.join(dir, "files")).sort()) {
  const p = path.join(dir, "files", n);
  const buf = fs.readFileSync(p);
  if (n.endsWith(".intel.json")) {
    sizes.push(buf.length);
    sidecarBytes += buf.length;
    sidecarGzip += zlib.gzipSync(buf, { level: 6 }).length;
  } else if (n.endsWith(".json")) {
    fileJsonBytes += buf.length;
  }
}
sizes.sort((a, b) => a - b);
const q = (f) => sizes[Math.min(sizes.length - 1, Math.floor(f * sizes.length))];
let sharedBytes = 0;
let sharedGzip = 0;
let sharedMaxBytes = 0;
// v3 §2: one document, or a manifest of prefix shards
const sharedNames =
  idx.intelShared === undefined
    ? []
    : typeof idx.intelShared === "string"
      ? [idx.intelShared]
      : idx.intelShared.shards.map((s) => s.file);
for (const name of sharedNames) {
  const buf = fs.readFileSync(path.join(dir, name));
  sharedBytes += buf.length;
  sharedMaxBytes = Math.max(sharedMaxBytes, buf.length);
  sharedGzip += zlib.gzipSync(buf, { level: 6 }).length;
}
console.log(
  JSON.stringify(
    {
      dir,
      files: sizes.length,
      sidecarBytes,
      sidecarGzipBytes: sidecarGzip,
      gzipRatio: Number((sidecarGzip / sidecarBytes).toFixed(3)),
      perFile: { min: sizes[0], p50: q(0.5), p90: q(0.9), max: sizes[sizes.length - 1], mean: Math.round(sidecarBytes / sizes.length) },
      sharedDoc: idx.intelShared,
      sharedShards: sharedNames.length,
      /** the biggest SINGLE request a panel makes for the shared table */
      sharedMaxBytes,
      sharedBytes,
      sharedGzipBytes: sharedGzip,
      sharedGzipRatio: sharedBytes ? Number((sharedGzip / sharedBytes).toFixed(3)) : null,
      servedFileJsonBytes: fileJsonBytes,
      ratioSidecarToFileJson: Number((sidecarBytes / fileJsonBytes).toFixed(2)),
      ratioWithSharedToFileJson: Number(((sidecarBytes + sharedBytes) / fileJsonBytes).toFixed(2)),
    },
    null,
    2,
  ),
);
