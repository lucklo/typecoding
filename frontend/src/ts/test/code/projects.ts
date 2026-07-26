// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Registry of code-typing projects (language × codebase) and the persistence key
 * for the user's last-opened project. The header ProjectSelector drives the
 * actual selection from the served catalog (`code_catalog.json`, gated by each
 * codebase's `available` flag); this list mirrors the catalog so the language-%
 * score can aggregate progress across every codebase of a language
 * (`languageTokenPercent`), and provides the boot default.
 *
 * Keep in sync with curation/sources.json (the build's source of truth).
 */
import {
  CodeLastProject,
  CodeLastProjectSchema,
} from "@monkeytype/schemas/codebases";

export type CodeProject = { language: string; codebase: string };

export const CODE_PROJECTS: readonly CodeProject[] = [
  { language: "c", codebase: "sqlite" },
  { language: "c", codebase: "curl" },
  { language: "c", codebase: "valkey" },
  { language: "c", codebase: "mimalloc" },
  { language: "c", codebase: "nginx" },
  { language: "c", codebase: "libuv" },
  { language: "c", codebase: "zstd" },
  { language: "c", codebase: "raylib" },
  { language: "c", codebase: "tmux" },
  { language: "c", codebase: "jq" },
  { language: "cpp", codebase: "nlohmann-json" },
  { language: "cpp", codebase: "godot" },
  { language: "cpp", codebase: "fmt" },
  { language: "cpp", codebase: "imgui" },
  { language: "cpp", codebase: "abseil-cpp" },
  { language: "cpp", codebase: "leveldb" },
  { language: "cpp", codebase: "re2" },
  { language: "cpp", codebase: "duckdb" },
  { language: "cpp", codebase: "mold" },
  { language: "cpp", codebase: "ninja" },
  { language: "csharp", codebase: "efcore" },
  { language: "csharp", codebase: "polly" },
  { language: "csharp", codebase: "avalonia" },
  { language: "csharp", codebase: "dapper" },
  { language: "csharp", codebase: "aspire" },
  { language: "csharp", codebase: "garnet" },
  { language: "csharp", codebase: "spectre-console" },
  { language: "csharp", codebase: "benchmarkdotnet" },
  { language: "csharp", codebase: "serilog" },
  { language: "csharp", codebase: "opentelemetry-dotnet" },
  { language: "go", codebase: "kubernetes" },
  { language: "go", codebase: "prometheus" },
  { language: "go", codebase: "hugo" },
  { language: "go", codebase: "etcd" },
  { language: "go", codebase: "caddy" },
  { language: "go", codebase: "gin" },
  { language: "go", codebase: "fzf" },
  { language: "go", codebase: "traefik" },
  { language: "go", codebase: "gh-cli" },
  { language: "go", codebase: "bubbletea" },
  { language: "go", codebase: "lazygit" },
  { language: "java", codebase: "netty" },
  { language: "java", codebase: "guava" },
  { language: "java", codebase: "lucene" },
  { language: "java", codebase: "rxjava" },
  { language: "java", codebase: "gson" },
  { language: "java", codebase: "libgdx" },
  { language: "java", codebase: "mockito" },
  { language: "java", codebase: "caffeine" },
  { language: "java", codebase: "graphhopper" },
  { language: "java", codebase: "jsoup" },
  { language: "javascript", codebase: "react" },
  { language: "javascript", codebase: "preact" },
  { language: "javascript", codebase: "express" },
  { language: "javascript", codebase: "fastify" },
  { language: "javascript", codebase: "axios" },
  { language: "javascript", codebase: "validatorjs" },
  { language: "javascript", codebase: "alpinejs" },
  { language: "javascript", codebase: "date-fns" },
  { language: "javascript", codebase: "cheerio" },
  { language: "javascript", codebase: "commander" },
  { language: "kotlin", codebase: "ktor" },
  { language: "kotlin", codebase: "okhttp" },
  { language: "kotlin", codebase: "kotlinx-coroutines" },
  { language: "kotlin", codebase: "kotlinx-serialization" },
  { language: "kotlin", codebase: "exposed" },
  { language: "kotlin", codebase: "coil" },
  { language: "kotlin", codebase: "arrow" },
  { language: "kotlin", codebase: "kotlinx-datetime" },
  { language: "kotlin", codebase: "clikt" },
  { language: "kotlin", codebase: "koin" },
  { language: "php", codebase: "composer" },
  { language: "php", codebase: "guzzle" },
  { language: "php", codebase: "monolog" },
  { language: "php", codebase: "carbon" },
  { language: "php", codebase: "slim" },
  { language: "php", codebase: "filament" },
  { language: "php", codebase: "pest" },
  { language: "php", codebase: "livewire" },
  { language: "php", codebase: "flysystem" },
  { language: "php", codebase: "ramsey-uuid" },
  { language: "python", codebase: "fastapi" },
  { language: "python", codebase: "flask" },
  { language: "python", codebase: "pydantic" },
  { language: "python", codebase: "loguru" },
  { language: "python", codebase: "typer" },
  { language: "python", codebase: "scrapy" },
  { language: "python", codebase: "sqlalchemy" },
  { language: "python", codebase: "celery" },
  { language: "python", codebase: "httpx" },
  { language: "python", codebase: "textual" },
  { language: "rust", codebase: "ripgrep" },
  { language: "rust", codebase: "tokio" },
  { language: "rust", codebase: "serde" },
  { language: "rust", codebase: "starship" },
  { language: "rust", codebase: "uv" },
  { language: "rust", codebase: "axum" },
  { language: "rust", codebase: "zellij" },
  { language: "rust", codebase: "nushell" },
  { language: "rust", codebase: "qdrant" },
  { language: "rust", codebase: "bevy" },
  { language: "swift", codebase: "alamofire" },
  { language: "swift", codebase: "vapor" },
  { language: "swift", codebase: "swift-collections" },
  { language: "swift", codebase: "snapkit" },
  { language: "swift", codebase: "kingfisher" },
  { language: "swift", codebase: "swift-composable-architecture" },
  { language: "swift", codebase: "swift-algorithms" },
  { language: "swift", codebase: "swift-argument-parser" },
  { language: "swift", codebase: "rectangle" },
  { language: "swift", codebase: "grdb" },
  { language: "typescript", codebase: "excalidraw" },
  { language: "typescript", codebase: "playwright" },
  { language: "typescript", codebase: "vite" },
  { language: "typescript", codebase: "zod" },
  { language: "typescript", codebase: "trpc" },
  { language: "typescript", codebase: "hono" },
  { language: "typescript", codebase: "drizzle-orm" },
  { language: "typescript", codebase: "astro" },
  { language: "typescript", codebase: "nest" },
  { language: "typescript", codebase: "tanstack-query" },
  { language: "zig", codebase: "zig" },
  { language: "zig", codebase: "tigerbeetle" },
  { language: "zig", codebase: "ghostty" },
  { language: "zig", codebase: "zls" },
  { language: "zig", codebase: "libxev" },
  { language: "zig", codebase: "http.zig" },
  { language: "zig", codebase: "zig-clap" },
  { language: "zig", codebase: "dvui" },
  { language: "zig", codebase: "mach" },
  { language: "zig", codebase: "libvaxis" },
];

/**
 * Display names for language ids (the catalog carries these too, but it loads
 * async; this static map lets synchronous UI — e.g. the completion screen —
 * prettify a language without awaiting the catalog). Falls back to the id.
 */
export const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  c: "C",
  cpp: "C++",
  csharp: "C#",
  go: "Go",
  java: "Java",
  javascript: "JavaScript",
  kotlin: "Kotlin",
  php: "PHP",
  python: "Python",
  rust: "Rust",
  swift: "Swift",
  typescript: "TypeScript",
  zig: "Zig",
};

/** Pretty display name for a language id (e.g. "cpp" -> "C++"); id if unknown. */
export function languageLabel(id: string): string {
  return LANGUAGE_LABELS[id] ?? id;
}

/** Boot default (overridable via the header picker; persisted per browser). */
export const DEFAULT_PROJECT: CodeProject = {
  language: "python",
  codebase: "fastapi",
};

/** localStorage key for the last-opened project (drives "resume last project"). */
export const CODE_LAST_PROJECT_KEY = "codeLastProject";

export { CodeLastProjectSchema };
export type { CodeLastProject };
