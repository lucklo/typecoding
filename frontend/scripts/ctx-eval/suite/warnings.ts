// Conformance suite point 2: run the shared --check-intel validator on a
// built dir and print the problem count plus EVERY warning grouped by
// pattern (the CLI prints only the first 20).
//   cd frontend && npx tsx scripts/ctx-eval/suite/warnings.ts <built codebase dir>
import { checkIntelDir } from "../../codebases/intel/check";

async function main(): Promise<void> {
const dir = process.argv[2];
if (dir === undefined) throw new Error("usage: warnings.ts <dir>");
const r = await checkIntelDir(dir);
const groups = new Map<string, { n: number; sample: string }>();
for (const w of r.warnings) {
  const key = w
    .replace(/^[^:]+: /, "")
    .replace(/symbol #\d+ [^:]+: [^ ]+ has sig but kind (\w+)/, "symbol has sig but kind $1")
    .replace(/symbol #\d+ [^:]+: [^ ]+ has type info but kind (\w+)/, "symbol has type info but kind $1")
    .replace(/corpus symbol [^ ]+ has no fileId \(([^)]*)\)/, (_m, p: string) => `corpus symbol has no fileId (${p.replace(/^.*\//, "…/")})`)
    .replace(/\d+/g, "N");
  const g = groups.get(key);
  if (g === undefined) groups.set(key, { n: 1, sample: w });
  else g.n++;
}
console.log(JSON.stringify({ dir, problems: r.problems.length, problemSamples: r.problems.slice(0, 10), warnings: r.warnings.length, groups: [...groups.entries()].sort((a, b) => b[1].n - a[1].n).map(([k, v]) => ({ pattern: k, count: v.n, sample: v.sample })), stats: r.stats }, (_k: string, v: unknown): unknown => (v instanceof Set ? v.size : v), 2));
}
void main();
