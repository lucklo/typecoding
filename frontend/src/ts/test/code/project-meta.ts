// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Editorial metadata for code-typing projects, keyed by `${language}/${codebase}`.
 *
 * `repoUrl`/`license` mirror the pinned codebase manifest (index.json); they're
 * duplicated here so the UI can render them without loading the manifest.
 * `summary` is a hand-written one-sentence description (<=140 chars), shown in the
 * codebase picker dropdown. `about` is a longer 2-3 sentence blurb, shown in the
 * file-bar "about this project" info dialog. Both are user-facing — keep accurate.
 */
export type CodeProjectMeta = {
  /** Full https URL to the upstream repository. */
  repoUrl: string;
  /** SPDX license identifier, e.g. "Apache-2.0". */
  license: string;
  /** <=140-char one-sentence description, shown in the codebase picker. */
  summary: string;
  /** 2-3 sentence description, shown in the file-bar "about this project" dialog. */
  about: string;
};

export const CODE_PROJECT_META: Readonly<Record<string, CodeProjectMeta>> = {
  "go/kubernetes": {
    repoUrl: "https://github.com/kubernetes/kubernetes",
    license: "Apache-2.0",
    summary:
      "Kubernetes is an open-source system for automating deployment, scaling, and management of containerized applications across host clusters.",
    about:
      "Kubernetes is an open-source platform for automating the deployment, scaling, and management of containerized applications. Written in Go, it groups containers into logical units and reconciles cluster state toward a declared desired configuration through a control-plane API and controllers. It originated at Google and is now maintained by the Cloud Native Computing Foundation.",
  },
  "c/sqlite": {
    repoUrl: "https://github.com/sqlite/sqlite",
    license: "blessing",
    summary:
      "SQLite is a self-contained, serverless, zero-configuration SQL database engine implemented as a C library and embedded in applications.",
    about:
      "SQLite is an embedded SQL database engine implemented as a C library that applications link directly into their process, requiring no separate server. It stores an entire database, including tables and indexes, in a single cross-platform disk file. Its source is in the public domain and it is among the most widely deployed database engines.",
  },
  "c/curl": {
    repoUrl: "https://github.com/curl/curl",
    license: "curl",
    summary:
      "curl is a C command-line tool and library (libcurl) for transferring data with URLs over protocols like HTTP, FTP, and many others.",
    about:
      "curl is a command-line tool and the libcurl C library for transferring data with URLs across many protocols, including HTTP, HTTPS, FTP, SMTP, and more. It handles features such as proxies, authentication, cookies, and TLS, and runs on a wide range of operating systems. The library is embedded in countless applications and devices.",
  },
  "c/valkey": {
    repoUrl: "https://github.com/valkey-io/valkey",
    license: "BSD-3-Clause",
    summary:
      "Valkey is an in-memory key-value data store in C, forked from Redis, used for caching, messaging, and as a database.",
    about:
      "Valkey is an in-memory key-value data store written in C that serves as a community-driven fork of Redis. It supports data structures such as strings, hashes, lists, sets, and sorted sets, and is used as a database, cache, and message broker. It offers persistence, replication, and clustering for distributed deployments.",
  },
  "c/mimalloc": {
    repoUrl: "https://github.com/microsoft/mimalloc",
    license: "MIT",
    summary:
      "mimalloc is a general-purpose memory allocator in C from Microsoft, usable as a drop-in replacement for the system malloc.",
    about:
      "mimalloc is a general-purpose memory allocator written in C, developed by Microsoft as a drop-in replacement for the system malloc. It can be linked into existing programs or preloaded at runtime, and uses free list sharding and other techniques to reduce fragmentation and contention. It runs across multiple platforms and compilers.",
  },
  "c/nginx": {
    repoUrl: "https://github.com/nginx/nginx",
    license: "BSD-2-Clause",
    summary:
      "nginx is a C-based HTTP server, reverse proxy, load balancer, and mail proxy.",
    about:
      "nginx is an HTTP server, reverse proxy, and load balancer written in C, also serving as a mail proxy and generic TCP/UDP proxy. It uses an event-driven, asynchronous architecture to handle many concurrent connections with low memory overhead. It is widely used to serve static content, terminate TLS, and front application servers.",
  },
  "c/libuv": {
    repoUrl: "https://github.com/libuv/libuv",
    license: "MIT",
    summary:
      "libuv is a C library providing cross-platform asynchronous I/O, an event loop, timers, and threading, originally built for Node.js.",
    about:
      "libuv is a multi-platform C library providing asynchronous I/O, originally developed for Node.js. It offers an event loop built on epoll, kqueue, IOCP, and similar mechanisms, along with abstractions for TCP and UDP sockets, file system operations, timers, child processes, and thread pools. It underpins event-driven runtimes across operating systems.",
  },
  "c/zstd": {
    repoUrl: "https://github.com/facebook/zstd",
    license: "BSD-3-Clause",
    summary:
      "Zstandard is a fast lossless compression algorithm and C library from Facebook, offering high ratios across a range of speed levels.",
    about:
      "Zstandard (zstd) is a lossless data compression algorithm and command-line tool written in C by Meta, offering a wide range of speed-to-ratio trade-offs through adjustable compression levels. It includes a dictionary mode for compressing many small files and provides a C library API for embedding. It targets real-time scenarios while remaining competitive with slower algorithms.",
  },
  "c/raylib": {
    repoUrl: "https://github.com/raysan5/raylib",
    license: "Zlib",
    summary:
      "raylib is a C library for programming games and graphics, with modules for audio, input, and 2D and 3D rendering.",
    about:
      "raylib is a C library for programming games and other graphics applications, designed with a simple, beginner-friendly API and no external dependencies. It provides modules for windowing, input, 2D and 3D rendering, audio, fonts, and math, building on OpenGL. It targets desktop platforms, the web, and others, and is intended as a learning-oriented framework.",
  },
  "c/tmux": {
    repoUrl: "https://github.com/tmux/tmux",
    license: "ISC",
    summary:
      "tmux is a terminal multiplexer in C that lets you run and switch between multiple terminal sessions in one window.",
    about:
      "tmux is a terminal multiplexer written in C that lets a user run and switch between multiple terminal sessions within a single window or connection. Sessions can be detached and later reattached, keeping programs running in the background, and windows can be split into panes. It follows a client-server model and is commonly used over remote SSH connections.",
  },
  "c/jq": {
    repoUrl: "https://github.com/jqlang/jq",
    license: "MIT",
    summary:
      "jq is a command-line JSON processor in C, providing a language for filtering, transforming, and querying JSON data.",
    about:
      "jq is a command-line processor for JSON written in C, used to slice, filter, map, and transform structured data using a concise functional query language. It reads JSON input and applies a program of filters to produce JSON or text output, with support for pipes, conditionals, and built-in functions. It is commonly used in shell scripts and data pipelines.",
  },
  "cpp/nlohmann-json": {
    repoUrl: "https://github.com/nlohmann/json",
    license: "MIT",
    summary:
      "nlohmann/json is a JSON parsing and serialization library for modern C++ with an intuitive, STL-like interface.",
    about:
      "nlohmann/json is a JSON parsing and serialization library for modern C++ distributed as a single header file. It maps JSON values onto intuitive STL-like containers, so objects behave like maps and arrays like vectors, and it supports user-defined type conversions via ADL. The library favors an expressive, idiomatic API over raw throughput.",
  },
  "cpp/godot": {
    repoUrl: "https://github.com/godotengine/godot",
    license: "MIT",
    summary:
      "Godot is a cross-platform game engine for 2D and 3D games, written in C++ with its own scripting language.",
    about:
      "Godot is a cross-platform game engine for building 2D and 3D games, with editor tooling and runtimes for desktop, mobile, web, and consoles. Its core is written in C++ and exposes a scene-and-node architecture scripted primarily through the built-in GDScript language. The engine is fully free and open source under the MIT license.",
  },
  "cpp/fmt": {
    repoUrl: "https://github.com/fmtlib/fmt",
    license: "MIT",
    summary:
      "fmt is a C++ formatting library providing a fast, type-safe alternative to printf and iostreams.",
    about:
      "fmt is a C++ formatting library that provides a safe and extensible alternative to printf and iostreams using Python-style replacement-field syntax. It performs compile-time format-string checking and supports custom type formatters, and its design served as the basis for the C++20 std::format facility. It can be used as a header-only library or compiled separately.",
  },
  "cpp/imgui": {
    repoUrl: "https://github.com/ocornut/imgui",
    license: "MIT",
    summary:
      "Dear ImGui is an immediate-mode graphical user interface library for C++, aimed at tools, debuggers, and game engines.",
    about:
      "Dear ImGui is an immediate-mode graphical user interface library for C++ aimed at tools, debugging overlays, and content-creation workflows. It produces optimized vertex buffers that the host application renders through its own graphics backend, making it portable across engines and APIs such as OpenGL, DirectX, and Vulkan. The immediate-mode model keeps no persistent widget state, so the UI is rebuilt each frame from application data.",
  },
  "cpp/abseil-cpp": {
    repoUrl: "https://github.com/abseil/abseil-cpp",
    license: "Apache-2.0",
    summary:
      "Abseil is a collection of C++ common libraries from Google, extending the standard library with utilities and data structures.",
    about:
      "Abseil is a collection of C++ libraries developed at Google that augment the standard library with common building blocks. It provides containers such as flat and node hash maps, string utilities, time and synchronization types, and the absl::Status error-handling type. The project tracks a live-at-head model, where users are expected to build against the latest commit.",
  },
  "cpp/leveldb": {
    repoUrl: "https://github.com/google/leveldb",
    license: "BSD-3-Clause",
    summary:
      "LevelDB is an embedded key-value storage library by Google, written in C++, providing ordered mappings from keys to values.",
    about:
      "LevelDB is an embedded key-value storage library written at Google that maps string keys to string values and keeps entries sorted by key. It is built on a log-structured merge-tree, supporting ordered iteration, atomic batch writes, and snapshots for consistent reads. The store runs in-process with no server and provides no networking or relational query layer.",
  },
  "cpp/re2": {
    repoUrl: "https://github.com/google/re2",
    license: "BSD-3-Clause",
    summary:
      "RE2 is a regular expression engine library in C++ from Google that runs in time linear in the size of the input.",
    about:
      "RE2 is a regular expression engine from Google that matches text in time linear to the input size. It avoids backtracking by compiling patterns into automata, which guarantees predictable performance and prevents catastrophic blowup on adversarial inputs. Written in C++, it deliberately omits backreferences and other constructs that cannot be evaluated efficiently.",
  },
  "cpp/duckdb": {
    repoUrl: "https://github.com/duckdb/duckdb",
    license: "MIT",
    summary:
      "DuckDB is an in-process analytical SQL database management system written in C++.",
    about:
      "DuckDB is an in-process analytical SQL database management system designed for online analytical processing workloads. Implemented in C++, it runs embedded inside the host application with no separate server and uses a columnar, vectorized execution engine. It can query data directly from formats such as Parquet and CSV and offers bindings for languages including Python and R.",
  },
  "cpp/mold": {
    repoUrl: "https://github.com/rui314/mold",
    license: "MIT",
    summary:
      "mold is a fast linker for Unix systems written in C++, serving as a drop-in replacement for existing linkers.",
    about:
      "mold is a linker for Unix-like systems that produces executables and shared libraries from object files. Written in C++, it parallelizes linking across multiple threads to shorten build turnaround for large projects, and it serves as a drop-in replacement for existing linkers such as GNU ld and gold. It targets ELF platforms including Linux.",
  },
  "cpp/ninja": {
    repoUrl: "https://github.com/ninja-build/ninja",
    license: "Apache-2.0",
    summary:
      "Ninja is a small build system written in C++ that focuses on speed, designed to be used by higher-level build generators.",
    about:
      "Ninja is a small build system focused on running builds as fast as possible once higher-level tools have generated its input files. Written in C++, it reads a low-level .ninja manifest describing commands and dependencies, and is designed to be emitted by generators such as CMake and Meson rather than written by hand. Its narrow scope keeps incremental rebuilds quick by minimizing per-build overhead.",
  },
  "csharp/efcore": {
    repoUrl: "https://github.com/dotnet/efcore",
    license: "MIT",
    summary:
      "Entity Framework Core is a modern object-database mapper (ORM) for .NET supporting LINQ queries, change tracking, and schema migrations.",
    about:
      "Entity Framework Core is an object-relational mapper for .NET that lets developers query and persist data using C# objects instead of writing SQL by hand. It supports multiple database providers including SQL Server, PostgreSQL, SQLite, and MySQL through a pluggable backend model. Its LINQ provider translates strongly typed queries into native SQL, and migrations keep the database schema in sync with the model.",
  },
  "csharp/polly": {
    repoUrl: "https://github.com/App-vNext/Polly",
    license: "BSD-3-Clause",
    summary:
      "Polly is a .NET resilience and transient-fault-handling library offering retry, circuit breaker, timeout, and fallback policies.",
    about:
      "Polly is a .NET resilience and transient-fault-handling library that helps applications recover from failures in remote calls and other unreliable operations. It expresses strategies such as retry, circuit breaker, timeout, hedging, rate limiting, and fallback through a fluent, composable API. Strategies can be combined into resilience pipelines and applied around any delegate or HTTP client call.",
  },
  "csharp/avalonia": {
    repoUrl: "https://github.com/AvaloniaUI/Avalonia",
    license: "MIT",
    summary:
      "Avalonia is a cross-platform UI framework for .NET for building desktop, mobile, and web applications with C# and XAML.",
    about:
      "Avalonia is a cross-platform UI framework for .NET that renders applications on Windows, macOS, Linux, iOS, Android, and the browser via WebAssembly. It uses XAML for declarative layouts and a Skia-based rendering pipeline that draws controls itself rather than relying on native widgets, giving consistent appearance across platforms. The framework supports data binding, styling, and the MVVM pattern.",
  },
  "csharp/dapper": {
    repoUrl: "https://github.com/DapperLib/Dapper",
    license: "Apache-2.0",
    summary:
      "Dapper is a lightweight object mapper for .NET that extends IDbConnection to map SQL query results to objects.",
    about:
      "Dapper is a lightweight object mapper for .NET that extends the IDbConnection interface with methods to execute SQL and map results to strongly typed objects. It sits close to raw ADO.NET, letting developers write their own queries while it handles parameterization and materialization of rows into entities. The library focuses on minimal overhead and is widely used where fine-grained control over SQL is preferred over a full ORM.",
  },
  "csharp/aspire": {
    repoUrl: "https://github.com/dotnet/aspire",
    license: "MIT",
    summary:
      ".NET Aspire is a toolset for building observable, production-ready distributed and cloud-native applications in .NET.",
    about:
      ".NET Aspire is an opinionated stack for building observable, production-ready distributed applications in .NET. It provides an app-host model where services, databases, caches, and other resources are wired together in C# code, along with a developer dashboard for inspecting logs, traces, and metrics. Aspire also supplies integration packages and a deployment manifest that describes the application's components for provisioning.",
  },
  "csharp/garnet": {
    repoUrl: "https://github.com/microsoft/garnet",
    license: "MIT",
    summary:
      "Garnet is a remote cache-store from Microsoft Research, written in .NET, that speaks the Redis (RESP) protocol with high throughput.",
    about:
      "Garnet is a remote cache-store from Microsoft Research that speaks the Redis serialization protocol, so existing Redis clients can connect without code changes. Written in C# on .NET, it supports a large subset of Redis commands across raw strings and analytical data structures, along with clustering, replication, and storage tiering beyond memory. Its design emphasizes high throughput and low latency on multi-core servers.",
  },
  "csharp/spectre-console": {
    repoUrl: "https://github.com/spectreconsole/spectre.console",
    license: "MIT",
    summary:
      "Spectre.Console is a .NET library for building rich console applications with formatted text, tables, prompts, and widgets.",
    about:
      "Spectre.Console is a .NET library for building richly formatted console applications. It renders tables, trees, progress bars, status spinners, prompts, and other widgets with colored, styled text, automatically adapting to the capabilities of the terminal. The package also includes a typed command-line parser for defining commands, arguments, and options in a structured way.",
  },
  "csharp/benchmarkdotnet": {
    repoUrl: "https://github.com/dotnet/BenchmarkDotNet",
    license: "MIT",
    summary:
      "BenchmarkDotNet is a .NET library for writing, running, and analyzing micro-benchmarks of code performance.",
    about:
      "BenchmarkDotNet is a .NET library for writing and running micro-benchmarks with statistical rigor. It handles warm-up, multiple iterations, and outlier detection automatically, then reports results with summary tables and supporting analysis. Benchmarks are defined as annotated methods, and the harness can compare different runtimes, configurations, and parameter sets in a single run.",
  },
  "csharp/serilog": {
    repoUrl: "https://github.com/serilog/serilog",
    license: "Apache-2.0",
    summary:
      "Serilog is a structured logging library for .NET that records events as structured data with pluggable output sinks.",
    about:
      "Serilog is a structured logging library for .NET that records log events as data with named properties rather than as plain text strings. Output is routed through configurable sinks to destinations such as files, consoles, databases, and log-aggregation services, while enrichers attach contextual information to each event. The structured approach makes logs easier to filter, search, and analyze downstream.",
  },
  "csharp/opentelemetry-dotnet": {
    repoUrl: "https://github.com/open-telemetry/opentelemetry-dotnet",
    license: "Apache-2.0",
    summary:
      "OpenTelemetry .NET is the .NET implementation of OpenTelemetry for collecting traces, metrics, and logs from applications.",
    about:
      "OpenTelemetry .NET is the official implementation of the OpenTelemetry observability framework for .NET applications. It provides APIs and SDKs for collecting distributed traces, metrics, and logs, building on the platform's native diagnostic primitives such as Activity and Meter. Telemetry can be exported to a range of backends through the OTLP protocol and other configurable exporters, enabling vendor-neutral monitoring.",
  },
  "go/prometheus": {
    repoUrl: "https://github.com/prometheus/prometheus",
    license: "Apache-2.0",
    summary:
      "Prometheus is a systems monitoring and alerting toolkit in Go that collects time-series metrics and queries them with PromQL.",
    about:
      "Prometheus is an open-source systems monitoring and alerting toolkit. Implemented in Go, it scrapes metrics from instrumented targets over HTTP and stores them as time series identified by metric name and key-value labels, queryable through its PromQL language. Its dimensional data model and pull-based collection are central to its design.",
  },
  "go/hugo": {
    repoUrl: "https://github.com/gohugoio/hugo",
    license: "Apache-2.0",
    summary:
      "Hugo is a static site generator written in Go that builds websites from Markdown content and templates.",
    about:
      "Hugo is an open-source static site generator written in Go. It renders content authored in Markdown together with templates into plain HTML files that can be served without a database or application runtime. It is known for compiling large sites quickly and supports flexible content organization, taxonomies, and themes.",
  },
  "go/etcd": {
    repoUrl: "https://github.com/etcd-io/etcd",
    license: "Apache-2.0",
    summary:
      "etcd is a distributed key-value store in Go that uses the Raft consensus algorithm for reliable cluster coordination.",
    about:
      "etcd is a distributed, reliable key-value store for the most critical data of a distributed system. Built in Go, it uses the Raft consensus algorithm to keep a replicated log consistent across a cluster of machines and exposes a watch API for observing key changes. It serves as the backing store for Kubernetes cluster state.",
  },
  "go/caddy": {
    repoUrl: "https://github.com/caddyserver/caddy",
    license: "Apache-2.0",
    summary:
      "Caddy is a web server written in Go with automatic HTTPS via ACME, serving static sites and acting as a reverse proxy.",
    about:
      "Caddy is an open-source web server and reverse proxy written in Go. It serves sites, applications, and APIs, and is distinguished by automatically obtaining and renewing TLS certificates for configured hostnames by default. Its functionality is extensible through modules and a JSON-based configuration that can be managed via an admin API.",
  },
  "go/gin": {
    repoUrl: "https://github.com/gin-gonic/gin",
    license: "MIT",
    summary:
      "Gin is an HTTP web framework for Go with a fast router and middleware support for building APIs.",
    about:
      "Gin is an HTTP web framework written in Go. It provides a routing engine, middleware support, and request data binding and validation for building web services and APIs. It uses a radix-tree-based router to match routes efficiently and offers a Martini-like API with reduced overhead.",
  },
  "go/fzf": {
    repoUrl: "https://github.com/junegunn/fzf",
    license: "MIT",
    summary:
      "fzf is a command-line fuzzy finder in Go for interactively filtering lists of files, processes, and other input.",
    about:
      "fzf is a general-purpose command-line fuzzy finder written in Go. It reads a list of items from standard input and provides an interactive interface to filter and select them by typing approximate matches. It integrates with shells and tools such as Vim, and can be composed into pipelines to fuzzy-search files, command history, and process lists.",
  },
  "go/traefik": {
    repoUrl: "https://github.com/traefik/traefik",
    license: "MIT",
    summary:
      "Traefik is a reverse proxy and load balancer in Go that auto-discovers services and routes HTTP and TCP traffic.",
    about:
      "Traefik is an open-source reverse proxy and load balancer for HTTP and TCP applications, written in Go. It discovers services automatically from providers such as Docker, Kubernetes, and Consul, and reconfigures its routing dynamically as services change without requiring restarts. It also supports automatic TLS certificate provisioning and a built-in dashboard.",
  },
  "go/gh-cli": {
    repoUrl: "https://github.com/cli/cli",
    license: "MIT",
    summary:
      "GitHub CLI is GitHub's official command-line tool in Go for managing pull requests, issues, and repositories from the terminal.",
    about:
      "GitHub CLI is the official command-line interface for GitHub, written in Go. It brings pull requests, issues, releases, and other GitHub features to the terminal, letting users manage repositories and workflows without a browser. It authenticates against GitHub and can be extended with custom commands through an extension system.",
  },
  "go/bubbletea": {
    repoUrl: "https://github.com/charmbracelet/bubbletea",
    license: "MIT",
    summary:
      "Bubble Tea is a Go framework for building terminal user interfaces based on the Elm architecture.",
    about:
      "Bubble Tea is a Go framework for building terminal user interfaces. It is based on The Elm Architecture, structuring applications around a model, message-driven update function, and view, which makes interactive TUIs predictable and composable. It is well suited to both simple command-line tools and full-screen terminal applications.",
  },
  "go/lazygit": {
    repoUrl: "https://github.com/jesseduffield/lazygit",
    license: "MIT",
    summary:
      "Lazygit is a terminal user interface for Git written in Go that simplifies staging, committing, and branching.",
    about:
      "Lazygit is a terminal user interface for Git, written in Go. It presents repository status, branches, commits, stashes, and diffs in interactive panels so that staging, committing, rebasing, and other operations can be performed with single keystrokes. It aims to make common and advanced Git workflows accessible without memorizing command-line syntax.",
  },
  "java/netty": {
    repoUrl: "https://github.com/netty/netty",
    license: "Apache-2.0",
    summary:
      "Netty is an asynchronous event-driven network application framework for Java for building protocol servers and clients.",
    about:
      "Netty is an asynchronous, event-driven network application framework for the Java Virtual Machine. It provides a unified API for building high-performance protocol servers and clients over TCP, UDP, and other transports. Its core abstraction is a pipeline of handlers through which inbound and outbound events flow, built on non-blocking NIO and pooled buffers.",
  },
  "java/guava": {
    repoUrl: "https://github.com/google/guava",
    license: "Apache-2.0",
    summary:
      "Guava is a set of Google's core Java libraries including collections, caching, primitives, concurrency, and I/O utilities.",
    about:
      "Guava is a set of core Java libraries from Google that extend the standard JDK. It supplies immutable collections, new collection types such as multimaps and multisets, utilities for caching, concurrency, primitives, strings, and functional idioms. The collections and utility classes are designed to reduce boilerplate and make common Java code more concise and safe.",
  },
  "java/lucene": {
    repoUrl: "https://github.com/apache/lucene",
    license: "Apache-2.0",
    summary:
      "Lucene is a Java text search engine library providing indexing and full-text search capabilities, maintained by Apache.",
    about:
      "Apache Lucene is a full-text search and indexing library written in Java. It provides the core machinery for building search applications: inverted indexes, tokenization and analysis, ranked retrieval, and query parsing. Lucene works on arbitrary text rather than a fixed schema and serves as the search engine underneath systems such as Elasticsearch and Solr.",
  },
  "java/rxjava": {
    repoUrl: "https://github.com/ReactiveX/RxJava",
    license: "Apache-2.0",
    summary:
      "RxJava is a Java implementation of Reactive Extensions for composing asynchronous, event-based programs using observable streams.",
    about:
      "RxJava is a Java implementation of Reactive Extensions for composing asynchronous and event-based programs using observable sequences. It models streams of data or events as Observable and Flowable types that can be transformed, combined, and filtered through a large set of operators. The library emphasizes backpressure handling so producers and consumers can run at different rates.",
  },
  "java/gson": {
    repoUrl: "https://github.com/google/gson",
    license: "Apache-2.0",
    summary:
      "Gson is a Google Java library for converting Java objects to and from JSON.",
    about:
      "Gson is a Java library from Google for converting Java objects to and from JSON. It can serialize and deserialize arbitrary objects, including ones whose source you cannot modify, without requiring annotations in the common case. Gson supports generics, custom type adapters, and both a streaming and a tree-based API for reading and writing JSON.",
  },
  "java/libgdx": {
    repoUrl: "https://github.com/libgdx/libgdx",
    license: "Apache-2.0",
    summary:
      "libGDX is a cross-platform Java game development framework for desktop, Android, iOS, and web.",
    about:
      "libGDX is a cross-platform game development framework written in Java. It lets developers write a game once and deploy it to desktop, Android, iOS, and the web through a shared application abstraction over OpenGL. The framework bundles modules for 2D and 3D rendering, audio, input, physics, and asset management, and drops to native code for performance-sensitive math and file operations.",
  },
  "java/mockito": {
    repoUrl: "https://github.com/mockito/mockito",
    license: "MIT",
    summary:
      "Mockito is a mocking framework for Java unit tests, used to create test doubles and verify interactions.",
    about:
      "Mockito is a mocking framework for Java unit tests. It lets developers create test doubles for collaborating objects, stub their method calls to return chosen values, and verify the interactions a unit under test makes. Its API favors a readable, behavior-driven style and integrates with test runners such as JUnit and TestNG.",
  },
  "java/caffeine": {
    repoUrl: "https://github.com/ben-manes/caffeine",
    license: "Apache-2.0",
    summary:
      "Caffeine is a high-performance in-memory caching library for Java based on a near-optimal eviction policy.",
    about:
      "Caffeine is a high-performance in-memory caching library for Java. It provides a near-optimal hit rate through an admission policy based on frequency and recency sketches, and supports size- and time-based eviction, automatic loading, and asynchronous refresh. Its API is modeled on Guava's cache, offering a largely compatible drop-in replacement.",
  },
  "java/graphhopper": {
    repoUrl: "https://github.com/graphhopper/graphhopper",
    license: "Apache-2.0",
    summary:
      "GraphHopper is a Java routing engine for road networks, providing directions and distance calculations from OpenStreetMap data.",
    about:
      "GraphHopper is an open-source routing engine written in Java that computes routes over OpenStreetMap data. It calculates directions, distances, and travel times for cars, bicycles, pedestrians, and other profiles, and exposes the results through a Java API and a web service. It uses techniques such as contraction hierarchies to answer shortest-path queries quickly on large road networks.",
  },
  "java/jsoup": {
    repoUrl: "https://github.com/jhy/jsoup",
    license: "MIT",
    summary:
      "jsoup is a Java library for parsing, extracting, and manipulating HTML using DOM, CSS, and jQuery-like methods.",
    about:
      "jsoup is a Java library for working with real-world HTML. It parses markup into a document model, extracts and manipulates data using DOM traversal and CSS or jQuery-like selectors, and cleans untrusted input against a configurable allowlist to prevent injection. jsoup tolerates malformed HTML and parses it the way modern browsers do.",
  },
  "javascript/react": {
    repoUrl: "https://github.com/facebook/react",
    license: "MIT",
    summary:
      "React is a JavaScript library for building user interfaces from composable components, using a virtual DOM and declarative rendering.",
    about:
      "React is a JavaScript library for building user interfaces from reusable, composable components. It models a UI as a tree of components whose declarative output is reconciled against a virtual DOM so only changed elements are updated. It supports client and server rendering and underpins frameworks across web and native platforms.",
  },
  "javascript/preact": {
    repoUrl: "https://github.com/preactjs/preact",
    license: "MIT",
    summary:
      "Preact is a lightweight JavaScript library with the same modern API as React, offering a small footprint for building user interfaces.",
    about:
      "Preact is a lightweight JavaScript view library that offers an API closely compatible with React but in a much smaller footprint. It renders components to the real DOM through a thin virtual-DOM diff and ships a compatibility layer so many React libraries run unchanged. Its small size makes it suitable for performance-sensitive and embeddable widgets.",
  },
  "javascript/express": {
    repoUrl: "https://github.com/expressjs/express",
    license: "MIT",
    summary:
      "Express is a minimal web application framework for Node.js providing routing, middleware, and HTTP utilities for building APIs and servers.",
    about:
      "Express is a minimal, unopinionated web framework for Node.js used to build HTTP servers and APIs. It centers on a middleware pipeline and a routing layer that map request methods and paths to handler functions. Its small core is extended through a large ecosystem of middleware for parsing, sessions, and other concerns.",
  },
  "javascript/fastify": {
    repoUrl: "https://github.com/fastify/fastify",
    license: "MIT",
    summary:
      "Fastify is a web framework for Node.js focused on low overhead, with schema-based validation and a plugin architecture.",
    about:
      "Fastify is a web framework for Node.js focused on low overhead and a strong plugin architecture. It validates and serializes payloads using JSON Schema, compiling schemas into optimized functions, and exposes an encapsulation model where plugins, hooks, and decorators are scoped to their registration. It is designed for building HTTP APIs with structured request and response handling.",
  },
  "javascript/axios": {
    repoUrl: "https://github.com/axios/axios",
    license: "MIT",
    summary:
      "Axios is a promise-based HTTP client for JavaScript that runs in the browser and Node.js for making requests and handling responses.",
    about:
      "Axios is a promise-based HTTP client for JavaScript that runs in both browsers and Node.js. It uses XMLHttpRequest in the browser and the http module on the server while presenting a single API for making requests, with automatic JSON transformation, request and response interceptors, and request cancellation.",
  },
  "javascript/validatorjs": {
    repoUrl: "https://github.com/validatorjs/validator.js",
    license: "MIT",
    summary:
      "Validator.js is a JavaScript library for string validation and sanitization, covering emails, URLs, and many other formats.",
    about:
      "validator.js is a JavaScript library of string validation and sanitization functions. It provides checks for formats such as email addresses, URLs, UUIDs, credit card numbers, and many other patterns, along with sanitizers that normalize or strip input. It operates on strings and works in both Node.js and the browser.",
  },
  "javascript/alpinejs": {
    repoUrl: "https://github.com/alpinejs/alpine",
    license: "MIT",
    summary:
      "Alpine.js is a lightweight JavaScript framework for adding reactive and declarative behavior to HTML markup directly in the page.",
    about:
      "Alpine.js is a small JavaScript framework for adding interactive behavior directly in HTML markup. It uses declarative attributes such as x-data, x-show, and x-on to bind state and events without a build step or a virtual DOM. It is intended to layer reactivity onto server-rendered or static pages with minimal JavaScript.",
  },
  "javascript/date-fns": {
    repoUrl: "https://github.com/date-fns/date-fns",
    license: "MIT",
    summary:
      "date-fns is a JavaScript library providing modular functions for parsing, formatting, and manipulating dates.",
    about:
      "date-fns is a JavaScript date utility library built as a collection of small, independent functions. Each operation, such as formatting, parsing, comparison, or arithmetic, is a pure function that takes a native Date and returns a result, which makes it tree-shakable. It is immutable by design and works in both Node.js and the browser.",
  },
  "javascript/cheerio": {
    repoUrl: "https://github.com/cheeriojs/cheerio",
    license: "MIT",
    summary:
      "Cheerio is a JavaScript library that parses HTML and XML, exposing a jQuery-like API for traversing and manipulating the document.",
    about:
      "Cheerio is a server-side library for parsing and manipulating HTML and XML in Node.js using a jQuery-like API. It loads markup into a traversable node tree and lets you select, modify, and extract elements with familiar selector syntax. It performs no rendering or script execution, making it well suited to scraping and template processing.",
  },
  "javascript/commander": {
    repoUrl: "https://github.com/tj/commander.js",
    license: "MIT",
    summary:
      "Commander.js is a JavaScript library for building command-line interfaces in Node.js, handling argument parsing and subcommands.",
    about:
      "Commander is a JavaScript library for building command-line interfaces in Node.js. It provides a declarative API for defining commands, options, arguments, and subcommands, and automatically parses process arguments and generates help output. It supports features such as variadic arguments, option coercion, and nested command hierarchies.",
  },
  "kotlin/ktor": {
    repoUrl: "https://github.com/ktorio/ktor",
    license: "Apache-2.0",
    summary:
      "Ktor is an asynchronous framework for building web applications, servers, and HTTP clients in Kotlin using coroutines.",
    about:
      "Ktor is an asynchronous framework for building connected applications in Kotlin, including web servers, HTTP clients, and microservices. It is built on Kotlin coroutines and uses a pipeline of pluggable features to handle requests, routing, content negotiation, and authentication. The same multiplatform client runs across JVM, JavaScript, and native targets.",
  },
  "kotlin/okhttp": {
    repoUrl: "https://github.com/square/okhttp",
    license: "Apache-2.0",
    summary:
      "OkHttp is an HTTP client for Android and JVM applications, written in Kotlin, supporting HTTP/2, connection pooling, and caching.",
    about:
      "OkHttp is an HTTP client developed by Square for JVM, Android, and GraalVM applications, written in Kotlin. It supports HTTP/2 so requests to the same host share a socket, connection pooling, transparent GZIP response compression, and a response cache to avoid repeated network requests. Its interceptor mechanism lets applications observe, rewrite, and retry calls.",
  },
  "kotlin/kotlinx-coroutines": {
    repoUrl: "https://github.com/Kotlin/kotlinx.coroutines",
    license: "Apache-2.0",
    summary:
      "kotlinx.coroutines is the official library providing coroutine support for asynchronous and concurrent programming in Kotlin.",
    about:
      "kotlinx.coroutines is the official library providing Kotlin's coroutine support for asynchronous and concurrent programming. It offers high-level primitives such as launch and async builders, structured concurrency through CoroutineScope, channels, and Flow for cold asynchronous streams. The library is multiplatform, targeting the JVM, JavaScript, and native platforms.",
  },
  "kotlin/kotlinx-serialization": {
    repoUrl: "https://github.com/Kotlin/kotlinx.serialization",
    license: "Apache-2.0",
    summary:
      "kotlinx.serialization is the official Kotlin library for serializing objects to and from JSON and other formats via compiler plugins.",
    about:
      "kotlinx.serialization is Kotlin's official multiplatform serialization library, converting between Kotlin objects and formats such as JSON, Protocol Buffers, and CBOR. It relies on a compiler plugin that generates serializers at compile time from classes annotated with @Serializable, avoiding runtime reflection. It supports the JVM, JavaScript, and native targets.",
  },
  "kotlin/exposed": {
    repoUrl: "https://github.com/JetBrains/Exposed",
    license: "Apache-2.0",
    summary:
      "Exposed is a Kotlin SQL framework from JetBrains offering a typesafe DSL and a lightweight ORM-style DAO over relational databases.",
    about:
      "Exposed is a Kotlin SQL library developed by JetBrains for working with relational databases on the JVM. It offers two layers: a typesafe DSL that maps SQL queries to Kotlin function calls, and a lightweight data-access-object API for entity-style access. It runs on top of database connectivity drivers such as JDBC and supports databases including PostgreSQL, MySQL, SQLite, and H2.",
  },
  "kotlin/coil": {
    repoUrl: "https://github.com/coil-kt/coil",
    license: "Apache-2.0",
    summary:
      "Coil is an image loading library for Android and Compose Multiplatform, written in Kotlin and built on coroutines.",
    about:
      "Coil is an image loading library for Android and Compose Multiplatform, written in Kotlin and backed by coroutines. It fetches, decodes, transforms, and caches images, with memory and disk caches and automatic request cancellation tied to lifecycle. It integrates with OkHttp for networking and supports formats including GIFs, SVGs, and video frames through optional modules.",
  },
  "kotlin/arrow": {
    repoUrl: "https://github.com/arrow-kt/arrow",
    license: "Apache-2.0",
    summary:
      "Arrow is a library bringing functional programming patterns and typed error handling to Kotlin.",
    about:
      "Arrow is a library for typed functional programming in Kotlin. It provides data types and abstractions such as Either, Option, and validated results for modeling errors and effects, along with utilities for immutable data manipulation through optics. It works with Kotlin's coroutines and suspend functions to express functional effects without a separate effect runtime.",
  },
  "kotlin/kotlinx-datetime": {
    repoUrl: "https://github.com/Kotlin/kotlinx-datetime",
    license: "Apache-2.0",
    summary:
      "kotlinx-datetime is the official Kotlin multiplatform library for working with dates, times, time zones, and instants.",
    about:
      "kotlinx-datetime is a Kotlin multiplatform library for handling dates, times, and time zones. It provides types such as LocalDate, LocalDateTime, LocalTime, and TimeZone, along with arithmetic over calendar periods and durations. It exposes a consistent API across the JVM, JavaScript, and native platforms, delegating to each platform's underlying date-time facilities.",
  },
  "kotlin/clikt": {
    repoUrl: "https://github.com/ajalt/clikt",
    license: "Apache-2.0",
    summary:
      "Clikt is a multiplatform Kotlin library for building command-line interfaces with parsing, subcommands, and argument handling.",
    about:
      "Clikt is a Kotlin library for building command-line interfaces with minimal boilerplate. It uses property delegates to declare options and arguments, deriving parsing, type conversion, and help text from the declarations, and supports subcommands composed into command hierarchies. It is multiplatform, running on the JVM, native, and JavaScript targets.",
  },
  "kotlin/koin": {
    repoUrl: "https://github.com/InsertKoinIO/koin",
    license: "Apache-2.0",
    summary:
      "Koin is a dependency injection framework for Kotlin, using a DSL to declare and resolve dependencies across Kotlin platforms.",
    about:
      "Koin is a dependency injection framework for Kotlin applications. It defines bindings through a Kotlin DSL and resolves dependencies at runtime, so the core approach needs no annotation processing or code-generation build step. It is multiplatform and integrates with Android, Ktor, and Compose, supporting scoped instances and lazy injection.",
  },
  "php/composer": {
    repoUrl: "https://github.com/composer/composer",
    license: "MIT",
    summary:
      "Composer is a dependency manager for PHP that handles per-project library installation and autoloading via a packages registry.",
    about:
      "Composer is a dependency manager for PHP, written in PHP itself. It resolves and installs the libraries a project declares in a composer.json file, locking exact versions in composer.lock for reproducible installs. It also generates a PSR-compliant autoloader so installed packages can be used without manual require statements.",
  },
  "php/guzzle": {
    repoUrl: "https://github.com/guzzle/guzzle",
    license: "MIT",
    summary:
      "Guzzle is a PHP HTTP client for sending requests and building web service clients, with PSR-7 message support.",
    about:
      "Guzzle is a PHP HTTP client for sending requests and integrating with web services. It implements the PSR-7 HTTP message interfaces and exposes both synchronous and asynchronous request APIs built on promises. A pluggable handler and middleware stack lets developers customize how requests are sent and responses are processed.",
  },
  "php/monolog": {
    repoUrl: "https://github.com/Seldaek/monolog",
    license: "MIT",
    summary:
      "Monolog is a logging library for PHP that sends logs to files, sockets, and many services via configurable handlers.",
    about:
      "Monolog is a logging library for PHP that implements the PSR-3 logger interface. It routes log records through handlers that can write to files, sockets, databases, email, and many third-party logging services, with processors that enrich records with extra context. Multiple handlers and formatters can be combined to send the same log to several destinations.",
  },
  "php/carbon": {
    repoUrl: "https://github.com/briannesbitt/Carbon",
    license: "MIT",
    summary:
      "Carbon is a date and time library for PHP that extends DateTime with a fluent API for manipulation and formatting.",
    about:
      'Carbon is a date and time library for PHP that extends the native DateTime class with a fluent, expressive API. It simplifies parsing, manipulation, comparison, and localized formatting of dates, and can produce human-readable relative differences such as "two hours ago". The current time can be mocked, making time-dependent code easier to test.',
  },
  "php/slim": {
    repoUrl: "https://github.com/slimphp/Slim",
    license: "MIT",
    summary:
      "Slim is a micro web framework for PHP for building APIs and web applications with routing and middleware.",
    about:
      "Slim is a micro framework for PHP used to build web applications and APIs. It centers on routing HTTP requests to callbacks and works with PSR-7 request and response objects passed through a middleware pipeline. Its minimal core leaves choices like templating and persistence to the developer, who composes additional components as needed.",
  },
  "php/filament": {
    repoUrl: "https://github.com/filamentphp/filament",
    license: "MIT",
    summary:
      "Filament is a collection of UI components for building admin panels and apps in Laravel using Livewire and Tailwind CSS.",
    about:
      "Filament is a collection of full-stack components for building admin panels and application interfaces in Laravel. It provides form builders, data tables, dashboards, and CRUD resources rendered with Livewire, Alpine.js, and Tailwind CSS. Developers configure interfaces largely through PHP classes rather than writing front-end markup by hand.",
  },
  "php/pest": {
    repoUrl: "https://github.com/pestphp/pest",
    license: "MIT",
    summary:
      "Pest is a testing framework for PHP with an expressive, minimal API built on top of PHPUnit.",
    about:
      "Pest is a testing framework for PHP with a focus on simplicity and readable, expressive test syntax. Built on top of PHPUnit, it lets tests be written as plain functions with a chainable expectation API instead of test classes. It adds features such as higher-order tests, datasets, and architecture testing while remaining compatible with the underlying PHPUnit ecosystem.",
  },
  "php/livewire": {
    repoUrl: "https://github.com/livewire/livewire",
    license: "MIT",
    summary:
      "Livewire is a full-stack framework for Laravel for building dynamic interfaces in PHP without writing much JavaScript.",
    about:
      "Livewire is a full-stack framework for Laravel that builds dynamic interfaces using server-rendered PHP components. Component state lives in PHP classes, and user interactions trigger AJAX requests that re-render the markup and patch the page, avoiding most hand-written JavaScript. It pairs with Alpine.js for client-side behavior when needed.",
  },
  "php/flysystem": {
    repoUrl: "https://github.com/thephpleague/flysystem",
    license: "MIT",
    summary:
      "Flysystem is a filesystem abstraction library for PHP providing a uniform API over local disks and cloud storage.",
    about:
      "Flysystem is a filesystem abstraction library for PHP from The PHP League. It exposes a single API for reading, writing, and managing files across storage backends such as the local disk, Amazon S3, FTP, and in-memory adapters. The uniform interface lets applications switch or combine storage providers without changing the surrounding code.",
  },
  "php/ramsey-uuid": {
    repoUrl: "https://github.com/ramsey/uuid",
    license: "MIT",
    summary:
      "Ramsey UUID is a PHP library for generating and working with universally unique identifiers (UUIDs).",
    about:
      "ramsey/uuid is a PHP library for generating and working with universally unique identifiers (UUIDs). It supports multiple RFC 4122 versions, including time-based, name-based, and random UUIDs, and can parse, compare, and format identifiers. Its codec and provider design lets developers customize how UUIDs are generated and represented.",
  },
  "python/fastapi": {
    repoUrl: "https://github.com/fastapi/fastapi",
    license: "MIT",
    summary:
      "FastAPI is a Python web framework for building APIs using standard type hints, with automatic validation and OpenAPI documentation.",
    about:
      "FastAPI is a Python web framework for building HTTP APIs, built on Starlette for the ASGI layer and Pydantic for data handling. It uses standard Python type hints to declare request and response models, which drives automatic data validation, serialization, and interactive OpenAPI documentation.",
  },
  "python/flask": {
    repoUrl: "https://github.com/pallets/flask",
    license: "BSD-3-Clause",
    summary:
      "Flask is a lightweight Python web framework providing routing, templating, and request handling without imposing project structure.",
    about:
      "Flask is a lightweight WSGI web framework for Python, maintained by the Pallets project. It keeps a small core built on Werkzeug and Jinja, leaving database access and form handling to extensions, and its design lets developers add only the components an application needs.",
  },
  "python/pydantic": {
    repoUrl: "https://github.com/pydantic/pydantic",
    license: "MIT",
    summary:
      "Pydantic is a Python data validation library that parses and validates data using standard type hints.",
    about:
      "Pydantic is a data validation library for Python that parses and validates input against models defined with standard type hints. Its core validation logic is implemented in Rust, and it produces clear, structured error messages while supporting serialization to and from formats such as JSON.",
  },
  "python/loguru": {
    repoUrl: "https://github.com/Delgan/loguru",
    license: "MIT",
    summary:
      "Loguru is a Python logging library that aims to make logging simpler with a preconfigured handler and concise API.",
    about:
      "Loguru is a logging library for Python designed to make logging straightforward to configure and use. It exposes a single preconfigured logger object and supports features such as automatic file rotation and retention, structured and colorized output, and improved exception tracebacks with variable values.",
  },
  "python/typer": {
    repoUrl: "https://github.com/fastapi/typer",
    license: "MIT",
    summary:
      "Typer is a Python library for building command-line interfaces using type hints, built on top of Click.",
    about:
      "Typer is a Python library for building command-line interfaces using type hints. Built on top of Click, it derives commands, arguments, and options from function signatures, providing automatic help text, shell completion, and validation with minimal boilerplate.",
  },
  "python/scrapy": {
    repoUrl: "https://github.com/scrapy/scrapy",
    license: "BSD-3-Clause",
    summary:
      "Scrapy is a Python framework for web crawling and scraping that extracts structured data from websites.",
    about:
      "Scrapy is a Python framework for web crawling and scraping that extracts structured data from websites. Built on the Twisted asynchronous networking engine, it provides spiders, item pipelines, and middleware, and handles requests concurrently to fetch and process pages at scale.",
  },
  "python/sqlalchemy": {
    repoUrl: "https://github.com/sqlalchemy/sqlalchemy",
    license: "MIT",
    summary:
      "SQLAlchemy is a Python SQL toolkit and object-relational mapper for database access and query construction.",
    about:
      "SQLAlchemy is a Python SQL toolkit and object-relational mapper for working with relational databases. It offers a Core layer that expresses SQL through Python constructs and an ORM that maps classes to tables, giving developers control over query generation across multiple database backends.",
  },
  "python/celery": {
    repoUrl: "https://github.com/celery/celery",
    license: "BSD-3-Clause",
    summary:
      "Celery is a distributed task queue for Python that runs work asynchronously across workers using message brokers.",
    about:
      "Celery is a distributed task queue for Python that runs work asynchronously outside the request cycle. It passes messages through brokers such as RabbitMQ or Redis to worker processes, and supports scheduled and periodic tasks, retries, and routing across multiple workers.",
  },
  "python/httpx": {
    repoUrl: "https://github.com/encode/httpx",
    license: "BSD-3-Clause",
    summary:
      "HTTPX is a Python HTTP client supporting synchronous and asynchronous requests, with HTTP/2 and connection pooling.",
    about:
      "HTTPX is an HTTP client for Python maintained by the Encode project, offering both synchronous and asynchronous request APIs. It supports HTTP/1.1 and HTTP/2, connection pooling, timeouts, and streaming, with a request and response interface similar to the Requests library.",
  },
  "python/textual": {
    repoUrl: "https://github.com/Textualize/textual",
    license: "MIT",
    summary:
      "Textual is a Python framework for building terminal user interfaces, with a layout and widget system inspired by the web.",
    about:
      "Textual is a Python framework for building text user interfaces that run in the terminal. It applies a layout and styling system inspired by CSS, provides a library of interactive widgets and an async event model, and can also serve the same applications in a web browser.",
  },
  "rust/ripgrep": {
    repoUrl: "https://github.com/BurntSushi/ripgrep",
    license: "MIT OR Unlicense",
    summary:
      "Ripgrep is a command-line search tool written in Rust that recursively searches directories for a regex pattern, respecting gitignore rules.",
    about:
      "ripgrep is a command-line search tool that recursively searches directories for a regular expression pattern. Written in Rust, it respects gitignore rules and skips hidden and binary files by default. It combines a finite-automata regex engine with parallel directory traversal and memory-mapped or buffered reading to search large trees.",
  },
  "rust/tokio": {
    repoUrl: "https://github.com/tokio-rs/tokio",
    license: "MIT",
    summary:
      "Tokio is an asynchronous runtime for Rust providing the building blocks for writing network applications.",
    about:
      "Tokio is an asynchronous runtime for the Rust programming language, providing the building blocks for writing network applications. It includes a multi-threaded work-stealing task scheduler, an event-driven I/O driver built on the operating system's readiness APIs, timers, and asynchronous versions of sockets and channels. It underpins much of Rust's async ecosystem.",
  },
  "rust/serde": {
    repoUrl: "https://github.com/serde-rs/serde",
    license: "MIT OR Apache-2.0",
    summary:
      "Serde is a framework for serializing and deserializing Rust data structures efficiently and generically.",
    about:
      "Serde is a framework for serializing and deserializing Rust data structures efficiently and generically. It uses derive macros to generate serialization code at compile time and decouples data types from formats through a data model, so a single struct can be encoded as JSON, YAML, MessagePack, and many other formats via separate crates.",
  },
  "rust/starship": {
    repoUrl: "https://github.com/starship/starship",
    license: "ISC",
    summary:
      "Starship is a cross-shell command-line prompt written in Rust that displays contextual information for your terminal session.",
    about:
      "Starship is a cross-shell command-line prompt written in Rust. It works with Bash, Zsh, Fish, PowerShell, and other shells, rendering contextual information such as the current Git branch, language versions, and command status. Modules are configurable through a single TOML file and are computed quickly so the prompt stays responsive.",
  },
  "rust/uv": {
    repoUrl: "https://github.com/astral-sh/uv",
    license: "MIT OR Apache-2.0",
    summary:
      "uv is a Python package and project manager written in Rust, handling installation, dependency resolution, and virtual environments.",
    about:
      "uv is a Python package and project manager written in Rust, developed by Astral. It handles dependency resolution, virtual environment creation, package installation, and Python interpreter management, serving as a drop-in replacement for tools like pip and pip-tools. A global module cache lets it deduplicate and reuse downloaded packages across projects.",
  },
  "rust/axum": {
    repoUrl: "https://github.com/tokio-rs/axum",
    license: "MIT",
    summary:
      "Axum is a web application framework for Rust built on Tokio, Tower, and Hyper with an ergonomic routing API.",
    about:
      "axum is a web application framework for Rust built on top of the Tokio runtime, Tower, and Hyper. It focuses on ergonomic routing and extractor-based request handling without macros, declaring handler inputs as typed function arguments. By building on the Tower middleware ecosystem, it shares reusable services for timeouts, tracing, and more.",
  },
  "rust/zellij": {
    repoUrl: "https://github.com/zellij-org/zellij",
    license: "MIT",
    summary:
      "Zellij is a terminal multiplexer and workspace written in Rust with panes, tabs, layouts, and a plugin system.",
    about:
      "Zellij is a terminal multiplexer and workspace written in Rust. It lets users split the terminal into panes, organize them into tabs, and detach and reattach persistent sessions. It features a layout system for predefined arrangements and a WebAssembly-based plugin system that allows extensions to be written in any language compiling to WASM.",
  },
  "rust/nushell": {
    repoUrl: "https://github.com/nushell/nushell",
    license: "MIT",
    summary:
      "Nushell is a shell written in Rust that treats command output as structured data with a typed pipeline.",
    about:
      "Nushell is a shell written in Rust that treats command output as structured data rather than plain text. Pipelines pass typed tables and records between commands, enabling filtering, sorting, and querying with a consistent set of operators. It runs on Linux, macOS, and Windows and can read formats like JSON, CSV, and TOML directly into its data model.",
  },
  "rust/qdrant": {
    repoUrl: "https://github.com/qdrant/qdrant",
    license: "Apache-2.0",
    summary:
      "Qdrant is a vector similarity search engine and database written in Rust for AI applications and semantic search.",
    about:
      "Qdrant is a vector similarity search engine and database written in Rust. It stores high-dimensional embeddings alongside JSON payloads and serves nearest-neighbor queries through REST and gRPC APIs, making it suited to semantic search and recommendation systems. It supports filtered search that combines vector similarity with conditions on payload fields.",
  },
  "rust/bevy": {
    repoUrl: "https://github.com/bevyengine/bevy",
    license: "MIT OR Apache-2.0",
    summary:
      "Bevy is a data-driven game engine for Rust built around an entity component system architecture.",
    about:
      "Bevy is a data-driven game engine built in Rust. Its architecture centers on an Entity Component System (ECS) that organizes game state as entities, components, and systems for parallel execution. It is modular and cross-platform, covering rendering, audio, input, and scenes, and emphasizes a plugin-based design where engine features and user code are added as composable plugins.",
  },
  "swift/alamofire": {
    repoUrl: "https://github.com/Alamofire/Alamofire",
    license: "MIT",
    summary:
      "Alamofire is an HTTP networking library for Swift built on top of Apple's URLSession.",
    about:
      "Alamofire is an HTTP networking library written in Swift, built on Apple's URL Loading System. It provides a chainable request and response interface for tasks such as parameter encoding, multipart uploads, downloads, authentication, and response validation and serialization. Its fluent API wraps URLSession to make common networking patterns concise on Apple platforms.",
  },
  "swift/vapor": {
    repoUrl: "https://github.com/vapor/vapor",
    license: "MIT",
    summary:
      "Vapor is a server-side web framework for Swift used to build backends, APIs, and web apps.",
    about:
      "Vapor is a web framework for Swift used to build backend services, APIs, and full server applications. It runs on the SwiftNIO non-blocking networking layer for asynchronous request handling and provides routing, middleware, an ORM (Fluent), authentication, and templating. It runs on both macOS and Linux.",
  },
  "swift/swift-collections": {
    repoUrl: "https://github.com/apple/swift-collections",
    license: "Apache-2.0",
    summary:
      "Swift Collections is an Apple package providing additional data structures such as deques and ordered sets for Swift.",
    about:
      "Swift Collections is an Apple package providing additional data structures that complement the Swift standard library. It includes types such as Deque, OrderedSet, OrderedDictionary, and persistent hashed collections. The implementations follow the standard library's conventions for value semantics and generic interfaces.",
  },
  "swift/snapkit": {
    repoUrl: "https://github.com/SnapKit/SnapKit",
    license: "MIT",
    summary:
      "SnapKit is an Auto Layout DSL for Swift that simplifies writing constraints on iOS and macOS.",
    about:
      "SnapKit is a Swift DSL for Auto Layout on iOS and macOS. It offers a concise, chainable syntax for declaring layout constraints in code as an alternative to verbose NSLayoutConstraint calls or Interface Builder. The library focuses on readability while mapping directly onto the underlying constraint system.",
  },
  "swift/kingfisher": {
    repoUrl: "https://github.com/onevcat/Kingfisher",
    license: "MIT",
    summary:
      "Kingfisher is a Swift library for downloading and caching images from the web on Apple platforms.",
    about:
      "Kingfisher is a Swift library for downloading and caching images from the web on Apple platforms. It provides asynchronous image loading with extensions for UIKit, AppKit, and SwiftUI, along with memory and disk caching, image processors, and transitions. The caching system is designed to reduce redundant network requests and decode work.",
  },
  "swift/swift-composable-architecture": {
    repoUrl: "https://github.com/pointfreeco/swift-composable-architecture",
    license: "MIT",
    summary:
      "The Composable Architecture is a Swift library for building SwiftUI and UIKit apps with state management, composition, and testing.",
    about:
      "The Composable Architecture (TCA) is a Swift library for building applications with a consistent, testable structure. It models features as reducers over state, actions, and effects, and composes them into larger features while handling side effects and dependencies explicitly. It integrates with SwiftUI and UIKit and emphasizes exhaustive testing of state changes.",
  },
  "swift/swift-algorithms": {
    repoUrl: "https://github.com/apple/swift-algorithms",
    license: "Apache-2.0",
    summary:
      "Swift Algorithms is an Apple package of sequence and collection algorithms for the Swift standard library.",
    about:
      "Swift Algorithms is an Apple package of sequence and collection algorithms that extend the Swift standard library. It adds operations such as chunking, combinations and permutations, windows, and various forms of unique and grouped iteration. The algorithms are implemented as generic extensions that integrate with existing Sequence and Collection types.",
  },
  "swift/swift-argument-parser": {
    repoUrl: "https://github.com/apple/swift-argument-parser",
    license: "Apache-2.0",
    summary:
      "Swift Argument Parser is an Apple library for parsing command-line arguments in Swift programs.",
    about:
      "Swift Argument Parser is an Apple library for building command-line interfaces in Swift. It maps command-line arguments, options, and flags onto Swift types using property wrappers and generates help text and usage information automatically. It supports subcommands and value validation for structuring complex CLI tools.",
  },
  "swift/rectangle": {
    repoUrl: "https://github.com/rxhanson/Rectangle",
    license: "MIT",
    summary:
      "Rectangle is a macOS app for moving and resizing windows using keyboard shortcuts and snap areas.",
    about:
      "Rectangle is a macOS application for moving and resizing windows using keyboard shortcuts and screen-edge snapping. Written in Swift, it lets users tile windows into halves, quarters, and other positions across one or more displays. It is a successor to the earlier Spectacle window manager and stores its layouts and shortcuts in configurable preferences.",
  },
  "swift/grdb": {
    repoUrl: "https://github.com/groue/GRDB.swift",
    license: "MIT",
    summary:
      "GRDB.swift is a SQLite database toolkit for Swift providing access, records, and migrations.",
    about:
      "GRDB is a Swift toolkit for working with SQLite databases on Apple platforms. It offers low-level SQL access alongside higher-level record types, a query interface, migrations, and database observation that notifies the app when queried data changes. It emphasizes type-safe access while keeping direct SQLite features available.",
  },
  "typescript/excalidraw": {
    repoUrl: "https://github.com/excalidraw/excalidraw",
    license: "MIT",
    summary:
      "Excalidraw is an open-source virtual whiteboard for sketching hand-drawn-style diagrams, built with React and TypeScript.",
    about:
      "Excalidraw is an open-source virtual whiteboard for sketching hand-drawn-style diagrams. It runs in the browser and renders shapes, arrows, and text onto an HTML canvas with a deliberately rough, sketchy aesthetic. It supports real-time collaboration and end-to-end encrypted shared sessions, and ships as both a hosted app and an embeddable React component.",
  },
  "typescript/playwright": {
    repoUrl: "https://github.com/microsoft/playwright",
    license: "Apache-2.0",
    summary:
      "Playwright is a Node.js library for end-to-end browser automation and testing across Chromium, Firefox, and WebKit.",
    about:
      "Playwright is a framework for end-to-end testing and browser automation. It drives Chromium, Firefox, and WebKit through a single API, enabling cross-browser tests written in TypeScript, JavaScript, Python, Java, or .NET. It features auto-waiting for elements, network interception, and isolated browser contexts for parallel test execution.",
  },
  "typescript/vite": {
    repoUrl: "https://github.com/vitejs/vite",
    license: "MIT",
    summary:
      "Vite is a frontend build tool and dev server for JavaScript and TypeScript projects, using native ES modules during development.",
    about:
      "Vite is a frontend build tool and development server for modern web projects. During development it serves source files over native ES modules for fast startup and hot module replacement, while production builds are bundled with Rolldown. It is framework-agnostic, supports TypeScript and JSX out of the box, and exposes a plugin API that remains compatible with much of the Rollup plugin ecosystem.",
  },
  "typescript/zod": {
    repoUrl: "https://github.com/colinhacks/zod",
    license: "MIT",
    summary:
      "Zod is a TypeScript-first schema declaration and validation library with static type inference.",
    about:
      "Zod is a TypeScript-first schema declaration and validation library. Developers define a schema once and Zod both validates data at runtime and infers a static TypeScript type from it, eliminating duplicate type definitions. It has zero dependencies and composes schemas for objects, arrays, unions, and custom refinements.",
  },
  "typescript/trpc": {
    repoUrl: "https://github.com/trpc/trpc",
    license: "MIT",
    summary:
      "tRPC is a TypeScript library for building end-to-end typesafe APIs without schemas or code generation.",
    about:
      "tRPC lets you build end-to-end typesafe APIs without schemas or code generation. Procedures defined on the server are consumed by the client as ordinary function calls, with TypeScript inferring input and output types across the boundary. It is transport-agnostic and integrates with frameworks such as Next.js and React Query.",
  },
  "typescript/hono": {
    repoUrl: "https://github.com/honojs/hono",
    license: "MIT",
    summary:
      "Hono is a small web framework for building APIs in TypeScript, running on many JavaScript runtimes and edge platforms.",
    about:
      "Hono is a small web framework for building HTTP applications and APIs on edge and serverless runtimes. It targets the Web Standards APIs so the same code runs on Cloudflare Workers, Deno, Bun, Node.js, and other platforms. It provides a typed routing layer, middleware, and a fast router implementation with minimal dependencies.",
  },
  "typescript/drizzle-orm": {
    repoUrl: "https://github.com/drizzle-team/drizzle-orm",
    license: "Apache-2.0",
    summary:
      "Drizzle ORM is a TypeScript SQL ORM and query builder for SQL databases with a typed schema.",
    about:
      "Drizzle ORM is a TypeScript ORM for SQL databases including PostgreSQL, MySQL, and SQLite. It lets you define schemas in TypeScript and write queries with a typed API that closely mirrors SQL, while inferring result types automatically. It is designed to be lightweight with no runtime dependencies and ships a companion toolkit for migrations.",
  },
  "typescript/astro": {
    repoUrl: "https://github.com/withastro/astro",
    license: "MIT",
    summary:
      "Astro is a web framework for building content-driven websites, rendering to static HTML with optional component islands.",
    about:
      "Astro is a web framework for building content-driven websites. It renders pages to HTML on the server by default and ships zero JavaScript unless a component is explicitly marked as interactive, an approach known as islands architecture. It supports UI components from React, Vue, Svelte, and other frameworks within the same project.",
  },
  "typescript/nest": {
    repoUrl: "https://github.com/nestjs/nest",
    license: "MIT",
    summary:
      "NestJS is a Node.js framework for building server-side applications in TypeScript using modular, dependency-injected architecture.",
    about:
      "NestJS is a framework for building server-side applications in Node.js. It organizes code into modules, controllers, and providers using decorators and dependency injection, drawing on patterns familiar from Angular. It is built with TypeScript and supports both Express and Fastify as the underlying HTTP platform.",
  },
  "typescript/tanstack-query": {
    repoUrl: "https://github.com/TanStack/query",
    license: "MIT",
    summary:
      "TanStack Query is an asynchronous state management library for fetching, caching, and syncing server data in TypeScript apps.",
    about:
      "TanStack Query is an asynchronous state management library for fetching, caching, and synchronizing server data. It handles caching, background refetching, and request deduplication so applications avoid hand-written data-fetching boilerplate. It is framework-agnostic, with adapters for React, Vue, Svelte, Solid, and Angular built on a shared core.",
  },
  "zig/zig": {
    repoUrl: "https://github.com/ziglang/zig",
    license: "MIT",
    summary:
      "Zig is a general-purpose programming language and toolchain for building robust, optimal, and reusable software, self-hosted in Zig.",
    about:
      "Zig is a general-purpose systems programming language and toolchain designed around explicit control: no hidden allocations, no hidden control flow, and compile-time code execution in place of a macro system. The compiler is self-hosted and also ships a C/C++ toolchain, making it a drop-in cross-compiler. This repository holds the compiler, the standard library, and the build system.",
  },
  "zig/tigerbeetle": {
    repoUrl: "https://github.com/tigerbeetle/tigerbeetle",
    license: "Apache-2.0",
    summary:
      "TigerBeetle is a distributed financial accounting database in Zig, built for double-entry bookkeeping at high throughput.",
    about:
      "TigerBeetle is a distributed database purpose-built for financial accounting, modelling double-entry bookkeeping over accounts and transfers rather than general-purpose SQL. It uses a deterministic state machine replicated by a consensus protocol, with static memory allocation and explicit fault tolerance for storage faults. It is written in Zig and tested under a deterministic simulator.",
  },
  "zig/ghostty": {
    repoUrl: "https://github.com/ghostty-org/ghostty",
    license: "MIT",
    summary:
      "Ghostty is a fast, feature-rich, cross-platform terminal emulator written in Zig with GPU-accelerated rendering and native UIs.",
    about:
      "Ghostty is a cross-platform terminal emulator that pairs GPU-accelerated rendering with platform-native user interfaces on macOS and Linux. Its core terminal implementation is a Zig library, with the surrounding application shells built per platform. It aims for broad terminal-emulation compatibility while keeping input latency and throughput competitive.",
  },
  "zig/zls": {
    repoUrl: "https://github.com/zigtools/zls",
    license: "MIT",
    summary:
      "ZLS is the Zig Language Server, providing completion, go-to-definition, diagnostics, and formatting to editors over LSP.",
    about:
      "ZLS is a language server for Zig that gives editors completion, go-to-definition, hover documentation, diagnostics, and formatting through the Language Server Protocol. It analyses Zig source directly, including comptime constructs, rather than relying on a separate index. It is community-maintained and works with any LSP-capable editor.",
  },
  "zig/libxev": {
    repoUrl: "https://github.com/mitchellh/libxev",
    license: "MIT",
    summary:
      "libxev is a cross-platform, high-performance event loop in Zig, exposing non-blocking I/O, timers, and signals with a C API too.",
    about:
      "libxev is an event loop library offering a unified, proactor-style interface over the fastest primitive on each platform: io_uring or epoll on Linux, kqueue on macOS and BSD, and WASI poll on WebAssembly. It covers non-blocking file and socket I/O, timers, signals, and process watching. Written in Zig, it is usable both as a Zig package and through a C API.",
  },
  "zig/http.zig": {
    repoUrl: "https://github.com/karlseguin/http.zig",
    license: "MIT",
    summary:
      "http.zig is an HTTP/1.1 server library for Zig with routing, middleware, and per-request arena allocation.",
    about:
      "http.zig is an HTTP/1.1 server implementation for Zig built around a blocking or non-blocking worker pool depending on the platform. It provides routing with path parameters, middleware, WebSocket upgrades, and a per-request arena allocator so handlers can allocate freely without manual cleanup. The API is designed to be small enough to read end to end.",
  },
  "zig/zig-clap": {
    repoUrl: "https://github.com/Hejsil/zig-clap",
    license: "MIT",
    summary:
      "zig-clap is a simple command-line argument parsing library for Zig, with parameters declared in a compact comptime string.",
    about:
      "zig-clap is a command-line argument parser for Zig that lets programs declare their flags and positional parameters as a comptime-parsed string, yielding a typed result struct. It supports short and long options, values, repeated flags, and generated help output. It is deliberately small, making it a readable example of comptime-driven API design.",
  },
  "zig/dvui": {
    repoUrl: "https://github.com/david-vanderson/dvui",
    license: "MIT",
    summary:
      "DVUI is an easy-to-integrate immediate-mode GUI library for Zig, with retained-mode conveniences and multiple rendering backends.",
    about:
      "DVUI is a graphical user interface library for Zig written in an immediate-mode style, where widgets are declared inside the frame loop rather than retained in a tree. It nonetheless keeps per-widget state across frames, so scrolling, text editing, and animations behave like a retained-mode toolkit. Backends include SDL, raylib, Dx11, and web via WebAssembly.",
  },
  "zig/mach": {
    repoUrl: "https://github.com/hexops/mach",
    license: "Apache-2.0 OR MIT",
    summary:
      "Mach is a game engine and graphics toolkit for Zig, providing cross-platform GPU, windowing, and audio building blocks.",
    about:
      "Mach is a game engine and graphics toolkit for Zig that exposes cross-platform GPU access, windowing, input, and audio as composable modules rather than a single monolithic runtime. It targets desktop platforms and the browser through WebAssembly, using WebGPU as the graphics abstraction. Its pieces are usable independently, so projects can adopt only the parts they need.",
  },
  "zig/libvaxis": {
    repoUrl: "https://github.com/rockorager/libvaxis",
    license: "MIT",
    summary:
      "libvaxis is a modern terminal UI library for Zig, using terminal feature detection instead of a terminfo database.",
    about:
      "libvaxis is a terminal user interface library for Zig that queries the terminal directly for its capabilities at startup rather than consulting a terminfo database. It supports modern terminal features such as truecolor, kitty keyboard protocol, images, and mouse reporting, and renders through a diffed internal screen buffer. It includes widgets for common TUI building blocks.",
  },
};

/** Look up editorial metadata for a project, or undefined if not registered. */
export function getCodeProjectMeta(
  language: string,
  codebase: string,
): CodeProjectMeta | undefined {
  return CODE_PROJECT_META[`${language}/${codebase}`];
}
