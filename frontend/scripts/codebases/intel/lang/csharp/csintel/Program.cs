// csintel — Roslyn source-set extractor for the typecode.sh intel sidecar (C#).
//
//   csintel <repoRoot> <outDir> [--sln=<path>] [--files=<list file>] [--tfm=net10.0]
//
// One process per codebase: MSBuildWorkspace loads the solution (design-time
// build, no compile), one project×TFM per .csproj (preferred TFM, else the
// highest netN.0, else netstandard), then every IdentifierToken of every
// served document is bound with the SemanticModel. Output (intel v2 shape,
// symbol IDS as strings — the TypeScript adapter hands it to the shared join):
//   <outDir>/symbols.json  { "<id>": IntelSymbol, ... }   global table (L0 ∪ L1)
//   <outDir>/files.json    [ { path, occurrences: [[line,col,len,id,role]], enclosing: [[line,endLine,id]] } ]
//   <outDir>/stats.json    counts, versions, unresolved samples
// L0 = every symbol some served file references (full record: structured sig,
// type shape + members with per-member symbol ids, declared type, docs with
// per-param docs, origin); L1 = every symbol an L0 record names (types in
// signatures, members) — also a full record; what L1 records name (L2) keeps
// its id and resolves only when the file's table already holds it.
// Determinism: invariant culture, projects/documents/tokens in ordinal path
// order, symbols emitted sorted by id, locals keyed by declaration position,
// no absolute paths ($DOTNET_ROOT/$NUGET_PACKAGES/repo root stripped).
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Xml.Linq;
using Microsoft.Build.Locator;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.MSBuild;

CultureInfo.DefaultThreadCurrentCulture = CultureInfo.InvariantCulture;
CultureInfo.DefaultThreadCurrentUICulture = CultureInfo.InvariantCulture;
CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
CultureInfo.CurrentUICulture = CultureInfo.InvariantCulture;

if (args.Length < 2)
{
    Console.Error.WriteLine("usage: csintel <repoRoot> <outDir> [--sln=<path>] [--files=<list file>] [--tfm=net10.0]");
    return 2;
}
var sw = Stopwatch.StartNew();
var repoRoot = Path.GetFullPath(args[0]).TrimEnd('/');
var outDir = Path.GetFullPath(args[1]);
string preferredTfm = Opt("tfm") ?? "net10.0";
string? slnOpt = Opt("sln");
string? filesOpt = Opt("files");
Directory.CreateDirectory(outDir);
var nugetRoot = (Environment.GetEnvironmentVariable("NUGET_PACKAGES") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".nuget", "packages")).TrimEnd('/');
var dotnetRoot = (Environment.GetEnvironmentVariable("DOTNET_ROOT") ?? "/usr/share/dotnet").TrimEnd('/');
HashSet<string>? served = filesOpt is null ? null : File.ReadAllLines(filesOpt).Select(l => l.Trim()).Where(l => l.Length > 0).ToHashSet(StringComparer.Ordinal);

var slnPath = slnOpt is not null ? Path.GetFullPath(slnOpt) : DiscoverSolution(repoRoot);
Console.Error.WriteLine($"[csintel] repo {repoRoot}; solution {slnPath ?? "(every csproj)"}; served files {(served is null ? "all" : served.Count.ToString())}");

var instances = MSBuildLocator.QueryVisualStudioInstances().ToList();
var instance = instances.FirstOrDefault(i => i.MSBuildPath.StartsWith(dotnetRoot + "/", StringComparison.Ordinal))
    ?? instances.OrderByDescending(i => i.Version).FirstOrDefault()
    ?? throw new InvalidOperationException("no .NET SDK found (set DOTNET_ROOT / PATH to the pinned SDK)");
MSBuildLocator.RegisterInstance(instance);
var stats = new Stats { Msbuild = instance.Version.ToString() };
Console.Error.WriteLine($"[csintel] msbuild {instance.Version} at $DOTNET_ROOT{instance.MSBuildPath[Math.Min(dotnetRoot.Length, instance.MSBuildPath.Length)..]}");

var ex = new Extractor(repoRoot, nugetRoot, dotnetRoot, stats);
await ex.Run(slnPath, preferredTfm, served);
ex.WriteOutput(outDir);
stats.WallSeconds = Math.Round(sw.Elapsed.TotalSeconds, 1);
stats.PeakRssMb = (int)(Process.GetCurrentProcess().PeakWorkingSet64 / 1048576);
File.WriteAllText(Path.Combine(outDir, "stats.json"), JsonSerializer.Serialize(stats, Json.Pretty) + "\n");
Console.Error.WriteLine($"[csintel] done: files={stats.Files} occ={stats.Occurrences} resolved={stats.Resolved} unresolved={stats.Unresolved} nameMismatch={stats.DroppedNameMismatch} symbols={stats.Symbols} (L0 {stats.L0}, L1 {stats.L1}) withDoc={stats.WithDoc} compileErrors={stats.CompileErrors} wall={stats.WallSeconds}s rss={stats.PeakRssMb}MB");
return 0;

string? Opt(string name)
{
    var p = $"--{name}=";
    return args.FirstOrDefault(a => a.StartsWith(p, StringComparison.Ordinal))?[p.Length..];
}

static string? DiscoverSolution(string root)
{
    static IEnumerable<string> Sln(string dir) =>
        Directory.Exists(dir)
            ? Directory.EnumerateFiles(dir).Where(f => f.EndsWith(".slnx", StringComparison.Ordinal) || f.EndsWith(".sln", StringComparison.Ordinal)).OrderBy(f => f, StringComparer.Ordinal)
            : Enumerable.Empty<string>();
    // .slnx before .sln at the same level (a repo migrating keeps both; slnx is the live one), root before src/
    var candidates = Sln(root).OrderBy(f => f.EndsWith(".slnx", StringComparison.Ordinal) ? 0 : 1).ThenBy(f => f, StringComparer.Ordinal).ToList();
    if (candidates.Count > 0) return candidates[0];
    candidates = Sln(Path.Combine(root, "src")).OrderBy(f => f.EndsWith(".slnx", StringComparison.Ordinal) ? 0 : 1).ThenBy(f => f, StringComparer.Ordinal).ToList();
    return candidates.Count > 0 ? candidates[0] : null;
}

/* ----------------------------------- output shapes ---------------------------------- */

class Stats
{
    public string Roslyn { get; set; } = typeof(Compilation).Assembly.GetName().Version?.ToString() ?? "?";
    public string Msbuild { get; set; } = "";
    public SortedSet<string> RefPacks { get; } = new(StringComparer.Ordinal);
    public int Projects, ProjectsLoaded, Files, Occurrences, Resolved, Unresolved, DroppedNameMismatch, Symbols, L0, L1, WithDoc, WithSig, WithType, WithMembers, WithDeclaredType, ParamDocs, CompileErrors, Generated, OtherOrigin, Inheritdoc;
    public SortedDictionary<string, int> Where { get; } = new(StringComparer.Ordinal);
    public SortedDictionary<string, int> Roles { get; } = new(StringComparer.Ordinal);
    public List<string> UnresolvedSamples { get; } = new();
    public List<string> NameMismatchSamples { get; } = new();
    public List<string> ProjectLog { get; } = new();
    public List<string> WorkspaceDiagnostics { get; } = new();
    public double WallSeconds { get; set; }
    public int PeakRssMb { get; set; }
}

static class Json
{
    public static readonly JsonSerializerOptions Compact = new() { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull, WriteIndented = false, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    public static readonly JsonSerializerOptions Pretty = new() { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull, WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, IncludeFields = true };
}

// property order = JSON key order (fixed, part of the determinism contract)
record TypeRef(string text, string? symbol);
record ParamRec(string? name, TypeRef? type, string? @default, bool? variadic, bool? optional, string? doc);
record SigRec(string? keyword, List<string>? modifiers, ParamRec? receiver, List<string>? typeParams, List<ParamRec> @params, List<ParamRec> returns);
record MemberRec(string name, string kind, TypeRef? type, string? sigText, string? doc, string? symbol, bool? exported, bool? @static);
record TypeInfoRec(string shape, TypeRef? underlying, List<TypeRef>? extends, List<TypeRef>? implements, List<string>? typeParams, List<MemberRec> members, int? memberTotal);
record DefRec(string where, string path, int? line, string? pkg, string? version, string? url, string? module);
record SymRec(string id, string kind, string name, string? qualifiedName, string signature, List<string>? doc, DefRec def, string tier, SigRec? sig, TypeInfoRec? type, TypeRef? declaredType, bool? exported);
record FileRec(string path, string project, List<object[]> occurrences, List<object[]> enclosing);

/* ------------------------------------- extractor ------------------------------------ */

class Extractor(string repoRoot, string nugetRoot, string dotnetRoot, Stats stats)
{
    const int MemberCap = 60;
    public Stats S => stats;
    readonly SortedDictionary<string, SymRec> symbols = new(StringComparer.Ordinal);
    /** L1 candidates: id → (symbol, compilation it was seen from), in first-seen order */
    readonly Dictionary<string, (ISymbol sym, Compilation comp)> pending = new(StringComparer.Ordinal);
    readonly List<string> pendingOrder = new();
    readonly List<FileRec> files = new();
    readonly HashSet<string> seenPaths = new(StringComparer.Ordinal);
    readonly Dictionary<string, string> nugetIdCase = new(StringComparer.OrdinalIgnoreCase);

    static readonly HashSet<string> StdlibPackages = new(StringComparer.OrdinalIgnoreCase)
    {
        "microsoft.netcore.app.ref", "microsoft.aspnetcore.app.ref", "microsoft.windowsdesktop.app.ref", "netstandard.library",
        "netstandard.library.ref", "microsoft.netframework.referenceassemblies", "microsoft.netframework.referenceassemblies.net462",
        "microsoft.netframework.referenceassemblies.net471", "microsoft.netframework.referenceassemblies.net472", "microsoft.netframework.referenceassemblies.net48",
    };

    public static readonly SymbolDisplayFormat SigFmt = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameOnly,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters | SymbolDisplayGenericsOptions.IncludeVariance,
        memberOptions: SymbolDisplayMemberOptions.IncludeParameters | SymbolDisplayMemberOptions.IncludeType | SymbolDisplayMemberOptions.IncludeRef | SymbolDisplayMemberOptions.IncludeContainingType | SymbolDisplayMemberOptions.IncludeModifiers | SymbolDisplayMemberOptions.IncludeAccessibility | SymbolDisplayMemberOptions.IncludeConstantValue,
        kindOptions: SymbolDisplayKindOptions.IncludeMemberKeyword | SymbolDisplayKindOptions.IncludeTypeKeyword | SymbolDisplayKindOptions.IncludeNamespaceKeyword,
        propertyStyle: SymbolDisplayPropertyStyle.ShowReadWriteDescriptor,
        parameterOptions: SymbolDisplayParameterOptions.IncludeName | SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeDefaultValue | SymbolDisplayParameterOptions.IncludeParamsRefOut | SymbolDisplayParameterOptions.IncludeExtensionThis,
        localOptions: SymbolDisplayLocalOptions.IncludeType | SymbolDisplayLocalOptions.IncludeConstantValue,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes | SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier | SymbolDisplayMiscellaneousOptions.EscapeKeywordIdentifiers);
    static readonly SymbolDisplayFormat MemberSigFmt = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameOnly,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
        memberOptions: SymbolDisplayMemberOptions.IncludeParameters | SymbolDisplayMemberOptions.IncludeType | SymbolDisplayMemberOptions.IncludeRef,
        parameterOptions: SymbolDisplayParameterOptions.IncludeName | SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeDefaultValue | SymbolDisplayParameterOptions.IncludeParamsRefOut,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes | SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier | SymbolDisplayMiscellaneousOptions.EscapeKeywordIdentifiers);
    static readonly SymbolDisplayFormat TypeFmt = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameOnly,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes | SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier | SymbolDisplayMiscellaneousOptions.EscapeKeywordIdentifiers);
    static readonly SymbolDisplayFormat QualFmt = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypes,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
        memberOptions: SymbolDisplayMemberOptions.IncludeContainingType,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes);
    static readonly SymbolDisplayFormat NsQualFmt = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes);
    static readonly SymbolDisplayFormat FqnFmt = new(
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        genericsOptions: SymbolDisplayGenericsOptions.None);

    public async Task Run(string? slnPath, string preferredTfm, HashSet<string>? served)
    {
        var props = new Dictionary<string, string>
        {
            ["NuGetAudit"] = "false",
            ["ContinuousIntegrationBuild"] = "true",
            ["Deterministic"] = "true",
            ["TreatWarningsAsErrors"] = "false",
            // same as deps.sh: no host-specific runtime identifier / AOT toolchain → OS-independent assets + lock files
            ["UseCurrentRuntimeIdentifier"] = "false",
            ["PublishAot"] = "false",
        };
        using var ws = MSBuildWorkspace.Create(props);
        ws.WorkspaceFailed += (_, e) =>
        {
            var m = e.Diagnostic.Message;
            var line = $"{e.Diagnostic.Kind}: {Scrub(m[..Math.Min(400, m.Length)])}";
            if (stats.WorkspaceDiagnostics.Count < 200) stats.WorkspaceDiagnostics.Add(line);
            Console.Error.WriteLine($"[ws] {line}");
        };
        Solution sln;
        if (slnPath is null)
        {
            var projs = Directory.EnumerateFiles(repoRoot, "*.csproj", SearchOption.AllDirectories)
                .Where(p => !p.Contains("/obj/") && !p.Contains("/bin/") && !p.Contains("/node_modules/"))
                .OrderBy(p => p, StringComparer.Ordinal).ToList();
            Solution? acc = null;
            foreach (var p in projs)
            {
                try { var pr = await ws.OpenProjectAsync(p); acc = pr.Solution; }
                catch (Exception e) { Console.Error.WriteLine($"[csintel] cannot open {Rel(p)}: {e.Message}"); }
            }
            sln = acc ?? throw new InvalidOperationException("no project could be opened");
        }
        else if (slnPath.EndsWith(".csproj", StringComparison.Ordinal)) sln = (await ws.OpenProjectAsync(slnPath)).Solution;
        else sln = await ws.OpenSolutionAsync(slnPath);
        stats.ProjectsLoaded = sln.Projects.Count();
        Console.Error.WriteLine($"[csintel] loaded {stats.ProjectsLoaded} project(TFM)s in {ElapsedS()}s");

        // one project per .csproj: preferred TFM, else the highest netN.0, else netstandard, else the first (sorted)
        var chosen = sln.Projects
            .Where(p => p.Language == LanguageNames.CSharp && p.FilePath is not null)
            .GroupBy(p => p.FilePath!, StringComparer.Ordinal)
            .Select(g => g.OrderByDescending(p => p.Name.EndsWith($"({preferredTfm})", StringComparison.Ordinal) ? 1000 : 0)
                          .ThenByDescending(p => TfmRank(p.Name)).ThenBy(p => p.Name, StringComparer.Ordinal).First())
            .OrderBy(p => p.FilePath, StringComparer.Ordinal).ToList();
        stats.Projects = chosen.Count;

        foreach (var project in chosen)
        {
            var comp = await project.GetCompilationAsync();
            if (comp is null) { stats.ProjectLog.Add($"{project.Name}: no compilation"); continue; }
            var errs = comp.GetDiagnostics().Where(d => d.Severity == DiagnosticSeverity.Error).ToList();
            stats.CompileErrors += errs.Count;
            var first = errs.Count > 0 ? Scrub(errs[0].ToString()) : "-";
            stats.ProjectLog.Add($"{project.Name}: {project.Documents.Count()} document(s), {errs.Count} error(s){(errs.Count > 0 ? $" (first: {first[..Math.Min(200, first.Length)]})" : "")}");
            Console.Error.WriteLine($"[csintel] {project.Name}: {errs.Count} error(s) {(errs.Count > 0 ? first[..Math.Min(160, first.Length)] : "")}");
            foreach (var doc in project.Documents.OrderBy(d => d.FilePath, StringComparer.Ordinal))
            {
                if (doc.FilePath is null || !doc.FilePath.StartsWith(repoRoot + "/", StringComparison.Ordinal)) continue;
                var rel = Rel(doc.FilePath);
                if (rel.Contains("/obj/") || rel.StartsWith("obj/") || rel.Contains("/bin/") || rel.StartsWith("bin/")) continue;
                if (served is not null && !served.Contains(rel)) continue;
                if (!seenPaths.Add(rel)) continue; // Dapper vs Dapper.StrongName: first project (sorted) wins
                var tree = await doc.GetSyntaxTreeAsync();
                if (tree is null) continue;
                var model = comp.GetSemanticModel(tree);
                var root = await tree.GetRootAsync();
                var fc = new FileWalk(this, rel, comp, model);
                foreach (var tok in root.DescendantTokens())
                {
                    if (tok.IsKind(SyntaxKind.IdentifierToken) && tok.Parent is not null) fc.Visit(tok);
                }
                fc.CollectEnclosing(root);
                files.Add(new FileRec(rel, project.Name, fc.Occurrences, fc.Enclosing));
                stats.Files++;
            }
        }
        stats.L0 = symbols.Count;
        Console.Error.WriteLine($"[csintel] L0: {stats.L0} symbol(s) from {stats.Files} file(s) in {ElapsedS()}s; building {pendingOrder.Count} L1 record(s)");
        // L1: every symbol an L0 record names, full record, no further collection
        foreach (var id in pendingOrder.OrderBy(i => i, StringComparer.Ordinal).ToList())
        {
            if (symbols.ContainsKey(id)) continue;
            var (sym, comp) = pending[id];
            symbols[id] = Build(sym, comp, id, collect: false);
            stats.L1++;
        }
        stats.Symbols = symbols.Count;
        foreach (var s in symbols.Values)
        {
            if (s.doc is not null) stats.WithDoc++;
            if (s.sig is not null) { stats.WithSig++; stats.ParamDocs += s.sig.@params.Count(p => p.doc is not null); }
            if (s.type is not null) { stats.WithType++; if (s.type.members.Count > 0) stats.WithMembers++; }
            if (s.declaredType is not null) stats.WithDeclaredType++;
            stats.Where[s.def.where] = stats.Where.GetValueOrDefault(s.def.where) + 1;
        }
    }

    public void WriteOutput(string outDir)
    {
        // symbols.json: one record per line in id order (diff-friendly, streamable)
        using (var w = new StreamWriter(Path.Combine(outDir, "symbols.json"), false, new UTF8Encoding(false)))
        {
            w.Write("{\n");
            bool firstSym = true;
            foreach (var (id, rec) in symbols)
            {
                if (!firstSym) w.Write(",\n");
                firstSym = false;
                w.Write(JsonSerializer.Serialize(id, Json.Compact));
                w.Write(":");
                w.Write(JsonSerializer.Serialize(rec, Json.Compact));
            }
            w.Write("\n}\n");
        }
        using (var w = new StreamWriter(Path.Combine(outDir, "files.json"), false, new UTF8Encoding(false)))
        {
            w.Write("[\n");
            bool firstFile = true;
            foreach (var f in files.OrderBy(f => f.path, StringComparer.Ordinal))
            {
                if (!firstFile) w.Write(",\n");
                firstFile = false;
                w.Write(JsonSerializer.Serialize(f, Json.Compact));
            }
            w.Write("\n]\n");
        }
    }

    static readonly Stopwatch clock = Stopwatch.StartNew();
    static string ElapsedS() => clock.Elapsed.TotalSeconds.ToString("F1", CultureInfo.InvariantCulture);

    public string Rel(string abs) => abs.StartsWith(repoRoot + "/", StringComparison.Ordinal) ? abs[(repoRoot.Length + 1)..].Replace('\\', '/') : abs.Replace('\\', '/');

    /** never let a host path reach the output */
    string Scrub(string s) => s.Replace(repoRoot, "$REPO").Replace(nugetRoot, "$NUGET_PACKAGES").Replace(dotnetRoot, "$DOTNET_ROOT");

    static int TfmRank(string name)
    {
        var i = name.LastIndexOf('(');
        if (i < 0 || !name.EndsWith(")", StringComparison.Ordinal)) return 0;
        var tfm = name[(i + 1)..^1];
        if (tfm.StartsWith("net", StringComparison.Ordinal) && tfm.Length >= 6 && char.IsDigit(tfm[3]) && tfm[4] == '.')
        {
            var dot = tfm.IndexOf('.');
            var major = int.TryParse(tfm[3..dot], NumberStyles.None, CultureInfo.InvariantCulture, out var m) ? m : 0;
            var pure = tfm.IndexOf('-') < 0 ? 1 : 0; // net10.0 > net10.0-windows
            return 1000 + major * 10 + pure;
        }
        if (tfm.StartsWith("netstandard", StringComparison.Ordinal)) return 500 + (tfm.EndsWith("2.1", StringComparison.Ordinal) ? 1 : 0);
        if (tfm.StartsWith("netcoreapp", StringComparison.Ordinal)) return 400;
        return 100;
    }

    /* ----------------------------------- identity ---------------------------------- */

    public static ISymbol Normalize(ISymbol sym)
    {
        if (sym is IAliasSymbol al) sym = al.Target;
        if (sym is IMethodSymbol { ReducedFrom: not null } red) sym = red.ReducedFrom!;
        if (sym is IMethodSymbol m && !SymbolEqualityComparer.Default.Equals(m, m.OriginalDefinition)) sym = m.OriginalDefinition;
        if (sym is INamedTypeSymbol nt && !SymbolEqualityComparer.Default.Equals(nt, nt.OriginalDefinition)) sym = nt.OriginalDefinition;
        if (sym is IPropertySymbol p && !SymbolEqualityComparer.Default.Equals(p, p.OriginalDefinition)) sym = p.OriginalDefinition;
        if (sym is IFieldSymbol f && !SymbolEqualityComparer.Default.Equals(f, f.OriginalDefinition)) sym = f.OriginalDefinition;
        if (sym is IEventSymbol e && !SymbolEqualityComparer.Default.Equals(e, e.OriginalDefinition)) sym = e.OriginalDefinition;
        return sym;
    }

    /** canonical id: XML doc-comment id for anything that has one; declaration-position ids for locals */
    public string? IdOf(ISymbol sym, string rel)
    {
        if (sym is ILocalSymbol or IParameterSymbol or IRangeVariableSymbol or ITypeParameterSymbol or ILabelSymbol or IMethodSymbol { MethodKind: MethodKind.LocalFunction or MethodKind.LambdaMethod or MethodKind.AnonymousFunction })
        {
            if (sym is ILabelSymbol) return null;
            var loc = sym.Locations.FirstOrDefault(l => l.IsInSource);
            if (loc is null)
            {
                // parameters / type parameters of metadata symbols have no position: key them under their owner
                var ownerId = sym.ContainingSymbol is null ? null : IdOf(Normalize(sym.ContainingSymbol), rel);
                return ownerId is null ? null : $"{ownerId}#{sym.Kind.ToString().ToLowerInvariant()}:{sym.Name}";
            }
            var ls = loc.GetLineSpan();
            var path = Rel(loc.SourceTree?.FilePath ?? rel);
            return $"local:{path}#{sym.Name}@{ls.StartLinePosition.Line + 1}:{ls.StartLinePosition.Character}";
        }
        if (sym is INamespaceSymbol ns && ns.IsGlobalNamespace) return null;
        if (sym is IArrayTypeSymbol arr) return IdOf(Normalize(arr.ElementType), rel) is { } e ? e + "[]" : null;
        if (sym is IPointerTypeSymbol or IFunctionPointerTypeSymbol or IDynamicTypeSymbol or IErrorTypeSymbol or IPreprocessingSymbol or IDiscardSymbol) return null;
        var doc = sym.GetDocumentationCommentId();
        return string.IsNullOrEmpty(doc) ? null : doc;
    }

    /** L0 intern from an occurrence: build the record now, collecting L1 targets. */
    public string? InternL0(ISymbol sym, Compilation comp, string rel)
    {
        var id = IdOf(sym, rel);
        if (id is null) return null;
        if (symbols.ContainsKey(id)) return id;
        symbols[id] = null!; // reserve (recursion guard: a member list may name its own type)
        symbols[id] = Build(sym, comp, id, collect: true);
        return id;
    }

    /** id of a symbol named by a record's structure (L1 candidate when collecting). */
    string? RefId(ISymbol? sym, Compilation comp, bool collect)
    {
        if (sym is null) return null;
        sym = Normalize(sym);
        var id = IdOf(sym, "");
        if (id is null || id.StartsWith("local:", StringComparison.Ordinal)) return id;
        if (collect && !symbols.ContainsKey(id) && !pending.ContainsKey(id)) { pending[id] = (sym, comp); pendingOrder.Add(id); }
        return id;
    }

    /* ------------------------------------- records ---------------------------------- */

    SymRec Build(ISymbol sym, Compilation comp, string id, bool collect)
    {
        var kind = KindOf(sym);
        var isCtor = sym is IMethodSymbol { MethodKind: MethodKind.Constructor or MethodKind.StaticConstructor };
        var name = NameOf(sym);
        var sigText = Collapse(sym.ToDisplayString(SigFmt));
        var doc = Docs(sym, out var paramDocs, out var returnsDoc, out var typeParamDocs);
        var def = DefOf(sym, comp);
        SigRec? sig = null; TypeInfoRec? typeInfo = null; TypeRef? declared = null;
        switch (sym)
        {
            case IMethodSymbol m: sig = SigOf(m, comp, paramDocs, returnsDoc, collect); break;
            case INamedTypeSymbol nt: typeInfo = TypeInfoOf(nt, comp, collect); break;
            case IPropertySymbol p: declared = TR(p.Type, comp, collect); break;
            case IFieldSymbol f: declared = TR(f.Type, comp, collect); break;
            case ILocalSymbol l: declared = TR(l.Type, comp, collect); break;
            case IParameterSymbol pa: declared = TR(pa.Type, comp, collect, RefPrefix(pa.RefKind)); break;
            case IEventSymbol ev: declared = TR(ev.Type, comp, collect); break;
        }
        var isLocalish = sym is ILocalSymbol or IParameterSymbol or IRangeVariableSymbol or ITypeParameterSymbol;
        bool? exported = isLocalish ? null : sym.DeclaredAccessibility is Accessibility.Public or Accessibility.Protected or Accessibility.ProtectedOrInternal;
        var qualified = isLocalish ? null : isCtor ? sym.ContainingType.ToDisplayString(QualFmt) : sym is INamedTypeSymbol ? sym.ToDisplayString(NsQualFmt) : sym.ToDisplayString(QualFmt);
        if (sym is INamespaceSymbol) { qualified = sym.ToDisplayString(); sigText = "namespace " + qualified; }
        return new SymRec(id, kind, name, qualified, Cap(sigText, 200), doc, def, "precise", sig, typeInfo, declared, exported);
    }

    /** the name as written at a use site: ctors by their type, explicit interface implementations by the member name */
    public static string NameOf(ISymbol sym)
    {
        if (sym is IMethodSymbol { MethodKind: MethodKind.Constructor or MethodKind.StaticConstructor }) return CtorName(sym.ContainingType);
        var n = sym.Name;
        if (sym is IMethodSymbol { ExplicitInterfaceImplementations.Length: > 0 } or IPropertySymbol { ExplicitInterfaceImplementations.Length: > 0 } or IEventSymbol { ExplicitInterfaceImplementations.Length: > 0 })
        {
            var dot = n.LastIndexOf('.');
            if (dot >= 0) n = n[(dot + 1)..];
        }
        return n;
    }

    static string CtorName(INamedTypeSymbol t)
    {
        // attributes are written by their short name in 99 % of the code ([NotNull]) — the record is named so
        if (t.Name.EndsWith("Attribute", StringComparison.Ordinal) && t.Name.Length > 9 && IsAttributeType(t)) return t.Name[..^9];
        return t.Name;
    }
    static bool IsAttributeType(INamedTypeSymbol t)
    {
        for (var b = t; b is not null; b = b.BaseType) if (b.Name == "Attribute" && b.ContainingNamespace?.ToDisplayString() == "System") return true;
        return false;
    }

    TypeRef? TR(ITypeSymbol? t, Compilation comp, bool collect, string prefix = "")
    {
        if (t is null) return null;
        var head = t;
        while (true)
        {
            if (head is IArrayTypeSymbol a) { head = a.ElementType; continue; }
            if (head is INamedTypeSymbol { IsGenericType: true, Name: "Nullable", ContainingNamespace.Name: "System" } n && n.TypeArguments.Length == 1) { head = n.TypeArguments[0]; continue; }
            if (head is IPointerTypeSymbol pt) { head = pt.PointedAtType; continue; }
            break;
        }
        string? symId = head is INamedTypeSymbol hn ? RefId(hn.OriginalDefinition, comp, collect) : null;
        return new TypeRef(prefix + t.ToDisplayString(TypeFmt), symId);
    }

    static string RefPrefix(RefKind k) => k switch { RefKind.Ref => "ref ", RefKind.Out => "out ", RefKind.In => "in ", RefKind.RefReadOnlyParameter => "ref readonly ", _ => "" };

    string? DefaultText(IParameterSymbol p)
    {
        if (!p.HasExplicitDefaultValue) return null;
        var v = p.ExplicitDefaultValue;
        if (v is null) return p.Type.IsValueType && p.Type is not INamedTypeSymbol { Name: "Nullable", ContainingNamespace.Name: "System" } ? "default" : "null";
        if (p.Type is INamedTypeSymbol { TypeKind: TypeKind.Enum } en)
        {
            var member = en.GetMembers().OfType<IFieldSymbol>().FirstOrDefault(f => f.HasConstantValue && Equals(f.ConstantValue, v));
            if (member is not null) return $"{en.Name}.{member.Name}";
        }
        return SymbolDisplay.FormatPrimitive(v, quoteStrings: true, useHexadecimalNumbers: false);
    }

    SigRec SigOf(IMethodSymbol m, Compilation comp, Dictionary<string, string> paramDocs, string? returnsDoc, bool collect)
    {
        var mods = new List<string>();
        if (m.MethodKind is not (MethodKind.LocalFunction or MethodKind.LambdaMethod or MethodKind.AnonymousFunction)) mods.Add(AccessibilityText(m.DeclaredAccessibility));
        if (m.IsStatic) mods.Add("static");
        if (m.IsAsync) mods.Add("async");
        if (m.IsAbstract) mods.Add("abstract");
        if (m.IsVirtual) mods.Add("virtual");
        if (m.IsOverride) mods.Add("override");
        if (m.IsSealed) mods.Add("sealed");
        if (m.IsExtensionMethod) mods.Add("extension");
        if (m.IsExtern) mods.Add("extern");
        if (m.IsReadOnly) mods.Add("readonly");
        var ps = m.Parameters.Select(p => new ParamRec(p.Name, TR(p.Type, comp, collect, RefPrefix(p.RefKind)), DefaultText(p),
            p.IsParams ? true : null, p.IsOptional ? true : null, paramDocs.GetValueOrDefault(p.Name))).ToList();
        ParamRec? receiver = null;
        if (m.IsExtensionMethod && ps.Count > 0) { receiver = ps[0]; ps = ps.Skip(1).ToList(); }
        else if (!m.IsStatic && m.ContainingType is not null && m.MethodKind is not (MethodKind.Constructor or MethodKind.LocalFunction or MethodKind.LambdaMethod or MethodKind.AnonymousFunction))
            receiver = new ParamRec("this", TR(m.ContainingType, comp, collect), null, null, null, null);
        var rets = m.ReturnsVoid ? new List<ParamRec>() : new List<ParamRec> { new(null, TR(m.ReturnType, comp, collect, RefPrefix(m.RefKind)), null, null, null, returnsDoc) };
        var tps = m.TypeParameters.Length == 0 ? null : m.TypeParameters.Select(TypeParamText).ToList();
        string? keyword = m.MethodKind switch { MethodKind.Constructor => "new", MethodKind.LocalFunction => "local function", MethodKind.Destructor => "~", _ => null };
        return new SigRec(keyword, mods.Count == 0 ? null : mods, receiver, tps, ps, rets);
    }

    static string TypeParamText(ITypeParameterSymbol tp)
    {
        var cs = new List<string>();
        if (tp.HasReferenceTypeConstraint) cs.Add("class");
        if (tp.HasValueTypeConstraint) cs.Add("struct");
        if (tp.HasUnmanagedTypeConstraint) cs.Add("unmanaged");
        if (tp.HasNotNullConstraint) cs.Add("notnull");
        cs.AddRange(tp.ConstraintTypes.Select(c => c.ToDisplayString(TypeFmt)));
        if (tp.HasConstructorConstraint) cs.Add("new()");
        var variance = tp.Variance switch { VarianceKind.In => "in ", VarianceKind.Out => "out ", _ => "" };
        return cs.Count == 0 ? variance + tp.Name : $"{variance}{tp.Name} : {string.Join(", ", cs)}";
    }

    static string AccessibilityText(Accessibility a) => a switch
    {
        Accessibility.Public => "public", Accessibility.Private => "private", Accessibility.Internal => "internal", Accessibility.Protected => "protected",
        Accessibility.ProtectedOrInternal => "protected internal", Accessibility.ProtectedAndInternal => "private protected", _ => a.ToString().ToLowerInvariant(),
    };

    public static bool IsCorpus(ISymbol s) => s.Locations.Any(l => l.IsInSource);

    static bool IsObjectMember(ISymbol m) => m.ContainingType is { SpecialType: SpecialType.System_Object or SpecialType.System_ValueType or SpecialType.System_Enum };

    TypeInfoRec TypeInfoOf(INamedTypeSymbol t, Compilation comp, bool collect)
    {
        var shape = t.TypeKind switch
        {
            TypeKind.Class => t.IsRecord ? "record" : "class",
            TypeKind.Struct => t.IsRecord ? "record" : "struct",
            TypeKind.Interface => "interface",
            TypeKind.Enum => "enum",
            TypeKind.Delegate => "function",
            _ => "other",
        };
        var ext = new List<TypeRef>();
        if (t.BaseType is not null && t.BaseType.SpecialType is not (SpecialType.System_Object or SpecialType.System_ValueType or SpecialType.System_Enum or SpecialType.System_MulticastDelegate or SpecialType.System_Delegate))
            ext.Add(TR(t.BaseType, comp, collect)!);
        var impl = t.Interfaces.Select(i => TR(i, comp, collect)!).ToList();
        var corpus = IsCorpus(t);
        var members = new List<MemberRec>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        void AddMembers(INamedTypeSymbol owner, bool inherited)
        {
            var all = owner.GetMembers()
                .Where(mm => !mm.IsImplicitlyDeclared && (mm.CanBeReferencedByName || mm is IMethodSymbol { MethodKind: MethodKind.Constructor })
                    && mm is not IMethodSymbol { MethodKind: MethodKind.PropertyGet or MethodKind.PropertySet or MethodKind.EventAdd or MethodKind.EventRemove or MethodKind.StaticConstructor or MethodKind.Destructor })
                .OrderBy(mm => mm.Name, StringComparer.Ordinal).ThenBy(mm => mm.ToDisplayString(MemberSigFmt), StringComparer.Ordinal);
            foreach (var mm in all)
            {
                if (inherited && mm is IMethodSymbol { MethodKind: MethodKind.Constructor }) continue;
                if (mm.DeclaredAccessibility is Accessibility.Private or Accessibility.Internal or Accessibility.ProtectedAndInternal && (!corpus || inherited)) continue;
                if (inherited && mm.IsStatic && owner.TypeKind != TypeKind.Interface) continue;
                var mk = mm switch
                {
                    IFieldSymbol f => owner.TypeKind == TypeKind.Enum ? "variant" : f.IsConst ? "constant" : "field",
                    IPropertySymbol => "property",
                    IMethodSymbol { MethodKind: MethodKind.Constructor } => "constructor",
                    IMethodSymbol => "method",
                    IEventSymbol => "field",
                    INamedTypeSymbol => "type",
                    _ => "field",
                };
                var msig = mm is IMethodSymbol ? Collapse(mm.ToDisplayString(MemberSigFmt)) : null;
                var key = $"{mm.Name}|{msig}";
                if (!seen.Add(key)) continue;
                var mdoc = FirstDocLine(mm);
                TypeRef? mt = mm switch { IFieldSymbol f => TR(f.Type, comp, collect), IPropertySymbol p => TR(p.Type, comp, collect), IEventSymbol e => TR(e.Type, comp, collect), _ => null };
                var mexported = mm.DeclaredAccessibility is Accessibility.Public or Accessibility.Protected or Accessibility.ProtectedOrInternal;
                var msym = RefId(mm, comp, collect);
                var mname = mm is IMethodSymbol { MethodKind: MethodKind.Constructor } ? t.Name : mm.Name;
                members.Add(new MemberRec(mname, mk, mt, msig is null ? null : Cap(msig, 200), mdoc, msym, mexported, mm.IsStatic ? true : null));
            }
        }
        AddMembers(t, inherited: false);
        if (t.TypeKind is TypeKind.Class or TypeKind.Struct)
        {
            for (var b = t.BaseType; b is not null && b.SpecialType is not (SpecialType.System_Object or SpecialType.System_ValueType or SpecialType.System_Enum); b = b.BaseType)
            {
                if (members.Count > 400) break;
                AddMembers(b.OriginalDefinition, inherited: true);
            }
        }
        else if (t.TypeKind == TypeKind.Interface)
        {
            foreach (var i in t.AllInterfaces.OrderBy(i => i.ToDisplayString(), StringComparer.Ordinal)) { if (members.Count > 400) break; AddMembers(i.OriginalDefinition, inherited: true); }
        }
        // overloads collapse to ONE row per (kind, name) — the IDE's "(+ N overloads)"; the row links the first
        // overload (by signature text) and the cap is spent on distinct names, not on 14 Write() variants
        var total = members.Count;
        members = members
            .GroupBy(m => $"{m.kind}:{m.name}", StringComparer.Ordinal)
            .Select(g =>
            {
                var sorted = g.OrderBy(m => m.sigText, StringComparer.Ordinal).ToList();
                var first = sorted[0];
                if (sorted.Count == 1) return first;
                var doc = sorted.Select(m => m.doc).FirstOrDefault(d => d is not null);
                var sig = first.sigText is null ? null : Cap($"{first.sigText} (+{sorted.Count - 1} overloads)", 200);
                return first with { sigText = sig, doc = doc };
            })
            .OrderByDescending(x => x.exported == true).ThenBy(x => x.name, StringComparer.Ordinal).ThenBy(x => x.sigText, StringComparer.Ordinal)
            .Take(MemberCap).ToList();
        var tps = t.TypeParameters.Length == 0 ? null : t.TypeParameters.Select(TypeParamText).ToList();
        TypeRef? underlying = t.TypeKind == TypeKind.Enum ? TR(t.EnumUnderlyingType, comp, collect)
            : t.TypeKind == TypeKind.Delegate && t.DelegateInvokeMethod is { } inv ? new TypeRef(Collapse(inv.ToDisplayString(MemberSigFmt)).Replace(" Invoke(", " ("), null)
            : null;
        return new TypeInfoRec(shape, underlying, ext.Count == 0 ? null : ext, impl.Count == 0 ? null : impl, tps, members, total > members.Count ? total : null);
    }

    /* -------------------------------------- origin ---------------------------------- */

    DefRec DefOf(ISymbol sym, Compilation comp)
    {
        if (sym is INamespaceSymbol ns)
        {
            // namespaces have no single definition site; classify by their constituents (sorted assembly names)
            var parts = ns.ConstituentNamespaces.OrderBy(c => c.ContainingAssembly?.Name ?? "", StringComparer.Ordinal).ToList();
            var src = parts.FirstOrDefault(c => c.ContainingAssembly is not null && SymbolEqualityComparer.Default.Equals(c.ContainingAssembly, comp.Assembly))
                ?? parts.FirstOrDefault(c => c.Locations.Any(l => l.IsInSource));
            if (src is not null) return new DefRec("corpus", "", null, ns.ToDisplayString(), null, null, null);
            var first = parts.FirstOrDefault(c => c.ContainingAssembly is not null);
            if (first?.ContainingAssembly is null) return new DefRec("corpus", "", null, ns.ToDisplayString(), null, null, null);
            var d = MetadataDef(first.ContainingAssembly, comp, ns.ToDisplayString(), ns.ToDisplayString());
            return d with { pkg = ns.ToDisplayString() };
        }
        var loc = sym.Locations.Where(l => l.IsInSource).OrderBy(l => l.SourceTree?.FilePath ?? "", StringComparer.Ordinal).ThenBy(l => l.SourceSpan.Start).FirstOrDefault();
        var nsName = sym.ContainingNamespace is { IsGlobalNamespace: false } cns ? cns.ToDisplayString() : null;
        var module = sym.ContainingAssembly?.Name;
        if (loc is not null)
        {
            var p = loc.SourceTree!.FilePath.Replace('\\', '/');
            var line = loc.GetLineSpan().StartLinePosition.Line + 1;
            var rel = p.StartsWith(repoRoot + "/", StringComparison.Ordinal) ? p[(repoRoot.Length + 1)..] : null;
            if (rel is not null && !rel.Contains("/obj/") && !rel.StartsWith("obj/", StringComparison.Ordinal))
                return new DefRec("corpus", rel, line, nsName, null, null, module);
            // source-generator output: obj/<cfg>/<tfm>/<generator>/<hint>.g.cs → $GENERATED/<generator>/<hint>
            stats.Generated++;
            var gen = rel is null ? Path.GetFileName(p) : GeneratedPath(rel);
            return new DefRec("corpus", gen, line, nsName, null, null, module);
        }
        var asm = sym.ContainingAssembly;
        if (asm is null) return Other(sym, nsName, module);
        var typeSym = sym as INamedTypeSymbol ?? sym.ContainingType;
        var fqn = typeSym?.OriginalDefinition.ToDisplayString(FqnFmt);
        var memberPart = sym is INamedTypeSymbol ? "" : sym is IMethodSymbol { MethodKind: MethodKind.Constructor } ? ".-ctor" : "." + sym.Name;
        var urlKey = fqn is null ? null : (fqn + memberPart).ToLowerInvariant().Replace('`', '-');
        return MetadataDef(asm, comp, nsName, urlKey);
    }

    static string GeneratedPath(string rel)
    {
        var i = rel.IndexOf("/obj/", StringComparison.Ordinal);
        var tail = i >= 0 ? rel[(i + 5)..] : rel.StartsWith("obj/", StringComparison.Ordinal) ? rel[4..] : rel;
        var segs = tail.Split('/');
        // <cfg>/<tfm>/[generated/]<generator assembly>/<generator type>/<hint>
        var rest = segs.Length > 2 ? segs[2..] : segs;
        if (rest.Length > 0 && rest[0] == "generated") rest = rest[1..];
        return "$GENERATED/" + string.Join('/', rest);
    }

    DefRec Other(ISymbol sym, string? ns, string? module)
    {
        stats.OtherOrigin++;
        var asm = sym.ContainingAssembly;
        return new DefRec("external", $"{asm?.Name ?? "?"}@{asm?.Identity.Version?.ToString() ?? "?"}", null, ns, asm?.Identity.Version?.ToString(), null, asm?.Name);
    }

    DefRec MetadataDef(IAssemblySymbol asm, Compilation comp, string? ns, string? urlKey)
    {
        var mref = comp.GetMetadataReference(asm) as PortableExecutableReference;
        var fp = (mref?.FilePath ?? "").Replace('\\', '/');
        var dll = Path.GetFileName(fp);
        if (fp.StartsWith(dotnetRoot + "/", StringComparison.Ordinal) && fp.Contains("/packs/"))
        {
            // $DOTNET_ROOT/packs/Microsoft.NETCore.App.Ref/10.0.11/ref/net10.0/System.Runtime.dll
            var parts = fp[(dotnetRoot.Length + 1)..].Split('/', StringSplitOptions.RemoveEmptyEntries);
            var pack = parts.Length > 2 ? parts[1] : "packs";
            var ver = parts.Length > 2 ? parts[2] : "";
            stats.RefPacks.Add($"{pack} {ver}");
            return new DefRec("stdlib", $"{pack}/{dll}", null, ns, ver, LearnUrl(urlKey), pack);
        }
        if (fp.StartsWith(nugetRoot + "/", StringComparison.Ordinal))
        {
            var parts = fp[(nugetRoot.Length + 1)..].Split('/', StringSplitOptions.RemoveEmptyEntries);
            var pkg = parts.Length > 0 ? parts[0] : "?";
            var ver = parts.Length > 1 ? parts[1] : "?";
            var rest = parts.Length > 2 ? string.Join('/', parts[2..]) : dll;
            if (StdlibPackages.Contains(pkg))
            {
                stats.RefPacks.Add($"{pkg} {ver}");
                return new DefRec("stdlib", $"{pkg}/{dll}", null, ns, ver, LearnUrl(urlKey), pkg);
            }
            return new DefRec("external", $"{pkg}@{ver}/{rest}", null, ns, ver, $"https://www.nuget.org/packages/{pkg}/{ver}", pkg);
        }
        stats.OtherOrigin++;
        return new DefRec("external", $"{asm.Name}@{asm.Identity.Version}/{dll}", null, ns, asm.Identity.Version.ToString(), null, asm.Name);
    }

    static string? LearnUrl(string? key) => key is null ? null : $"https://learn.microsoft.com/dotnet/api/{key}";

    /* --------------------------------------- kinds ---------------------------------- */

    static string KindOf(ISymbol s) => s switch
    {
        INamedTypeSymbol t => t.TypeKind switch { TypeKind.Class => "class", TypeKind.Struct => "struct", TypeKind.Interface => "interface", TypeKind.Enum => "enum", _ => "type" },
        IMethodSymbol { MethodKind: MethodKind.LocalFunction or MethodKind.LambdaMethod or MethodKind.AnonymousFunction } => "function",
        IMethodSymbol => "method",
        IPropertySymbol => "field",
        IFieldSymbol f => f.IsConst || f.ContainingType?.TypeKind == TypeKind.Enum ? "constant" : "field",
        IEventSymbol => "field",
        ILocalSymbol l => l.IsConst ? "constant" : "variable",
        IParameterSymbol => "parameter",
        IRangeVariableSymbol => "variable",
        INamespaceSymbol => "package",
        ITypeParameterSymbol => "type",
        IArrayTypeSymbol => "type",
        _ => "unknown",
    };

    public static string Collapse(string s) => string.Join(' ', s.Split((char[])null!, StringSplitOptions.RemoveEmptyEntries));
    static string Cap(string s, int n) => s.Length <= n ? s : s[..(n - 1)] + "…";

    /* ---------------------------------------- docs ---------------------------------- */

    string? FirstDocLine(ISymbol s) => Docs(s, out _, out _, out _)?.FirstOrDefault();

    List<string>? Docs(ISymbol s, out Dictionary<string, string> paramDocs, out string? returnsDoc, out Dictionary<string, string> typeParamDocs)
    {
        paramDocs = new(StringComparer.Ordinal); returnsDoc = null; typeParamDocs = new(StringComparer.Ordinal);
        var xml = DocXml(s, 0);
        if (string.IsNullOrWhiteSpace(xml)) return null;
        try
        {
            var trimmed = xml.TrimStart();
            var x = XDocument.Parse(trimmed.StartsWith("<?xml", StringComparison.Ordinal) ? xml : "<r>" + xml + "</r>");
            var root = x.Root!;
            var lines = new List<string>();
            foreach (var sec in new[] { "summary", "remarks" })
                foreach (var e in root.Descendants(sec)) { var t = Text(e); if (t.Length > 0) lines.AddRange(t.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0)); }
            foreach (var e in root.Descendants("param")) { var n = (string?)e.Attribute("name"); if (n is not null) { var t = Text(e).Trim(); if (t.Length > 0) paramDocs[n] = Collapse(t); } }
            foreach (var e in root.Descendants("typeparam")) { var n = (string?)e.Attribute("name"); if (n is not null) typeParamDocs[n] = Collapse(Text(e).Trim()); }
            var r = root.Descendants("returns").FirstOrDefault() ?? root.Descendants("value").FirstOrDefault();
            if (r is not null) { var t = Collapse(Text(r).Trim()); if (t.Length > 0) returnsDoc = t; }
            foreach (var e in root.Descendants("exception")) { var t = Text(e).Trim(); lines.Add("throws " + CrefName((string?)e.Attribute("cref")) + (t.Length > 0 ? ": " + Collapse(t) : "")); }
            return lines.Count == 0 ? null : lines.Take(12).ToList();
        }
        catch { return null; }
    }

    /** XML docs; a bare <inheritdoc/> is followed to the overridden / implemented / base member (depth ≤ 4). */
    string? DocXml(ISymbol s, int depth)
    {
        string? xml = null;
        try { xml = s.GetDocumentationCommentXml(expandIncludes: true); } catch { }
        if (depth > 4) return xml;
        if (!string.IsNullOrWhiteSpace(xml) && !xml.Contains("<inheritdoc", StringComparison.Ordinal)) return xml;
        if (!string.IsNullOrWhiteSpace(xml) && xml.Contains("<summary", StringComparison.Ordinal)) return xml;
        var target = InheritTarget(s);
        if (target is null) return xml;
        var inherited = DocXml(target, depth + 1);
        if (!string.IsNullOrWhiteSpace(inherited)) { if (depth == 0) stats.Inheritdoc++; return inherited; }
        return xml;
    }

    static ISymbol? InheritTarget(ISymbol s)
    {
        switch (s)
        {
            case IMethodSymbol m:
                if (m.OverriddenMethod is not null) return m.OverriddenMethod;
                if (m.ExplicitInterfaceImplementations.Length > 0) return m.ExplicitInterfaceImplementations[0];
                return ImplementedInterfaceMember(m);
            case IPropertySymbol p:
                if (p.OverriddenProperty is not null) return p.OverriddenProperty;
                if (p.ExplicitInterfaceImplementations.Length > 0) return p.ExplicitInterfaceImplementations[0];
                return ImplementedInterfaceMember(p);
            case IEventSymbol e:
                if (e.OverriddenEvent is not null) return e.OverriddenEvent;
                return ImplementedInterfaceMember(e);
            case INamedTypeSymbol t:
                return t.BaseType is { SpecialType: SpecialType.None } b ? b : t.Interfaces.FirstOrDefault();
        }
        return null;
    }

    static ISymbol? ImplementedInterfaceMember(ISymbol member)
    {
        var t = member.ContainingType;
        if (t is null) return null;
        foreach (var i in t.AllInterfaces.OrderBy(i => i.ToDisplayString(), StringComparer.Ordinal))
            foreach (var im in i.GetMembers().OrderBy(x => x.Name, StringComparer.Ordinal))
            {
                if (im.Name != member.Name) continue;
                var impl = t.FindImplementationForInterfaceMember(im);
                if (impl is not null && SymbolEqualityComparer.Default.Equals(impl, member)) return im;
            }
        return null;
    }

    static string CrefName(string? cref) => cref is null ? "" : cref.Length > 2 && cref[1] == ':' ? cref[2..].Split('(')[0].Split('.').Last().Replace('`', '<') : cref;

    static string Text(XElement e)
    {
        var sb = new StringBuilder();
        foreach (var n in e.Nodes())
        {
            if (n is XText t) sb.Append(t.Value);
            else if (n is XElement c)
            {
                switch (c.Name.LocalName)
                {
                    case "see": case "seealso":
                        var inner = Text(c);
                        sb.Append(inner.Trim().Length > 0 ? inner : CrefName((string?)c.Attribute("cref") ?? (string?)c.Attribute("langword") ?? (string?)c.Attribute("href")));
                        break;
                    case "paramref": case "typeparamref": sb.Append((string?)c.Attribute("name")); break;
                    case "para": sb.Append('\n').Append(Text(c)).Append('\n'); break;
                    case "c": case "code": sb.Append('`').Append(Text(c).Trim()).Append('`'); break;
                    case "list": foreach (var item in c.Elements("item")) sb.Append("\n- ").Append(Collapse(Text(item))); sb.Append('\n'); break;
                    case "item": case "description": case "term": sb.Append(Text(c)).Append(' '); break;
                    default: sb.Append(Text(c)); break;
                }
            }
        }
        return System.Text.RegularExpressions.Regex.Replace(sb.ToString(), "[ \t]+", " ");
    }

    /* ------------------------------------- file walk -------------------------------- */

    class FileWalk(Extractor ex, string rel, Compilation comp, SemanticModel model)
    {
        public readonly List<object[]> Occurrences = new();
        public readonly List<object[]> Enclosing = new();
        readonly HashSet<string> declaredHere = new(StringComparer.Ordinal);

        public void Visit(SyntaxToken tok)
        {
            var node = tok.Parent!;
            if (node is IdentifierNameSyntax { IsVar: true }) return; // `var` binds to the inferred type: never an occurrence
            if (node is IdentifierNameSyntax { Identifier.Text: "nameof" } && node.Parent is InvocationExpressionSyntax) return; // contextual keyword
            ISymbol? sym = null; string role = "ref";
            if (node is BaseTypeDeclarationSyntax or MethodDeclarationSyntax or PropertyDeclarationSyntax or VariableDeclaratorSyntax or ParameterSyntax or TypeParameterSyntax or EnumMemberDeclarationSyntax or ConstructorDeclarationSyntax or EventDeclarationSyntax or LocalFunctionStatementSyntax or SingleVariableDesignationSyntax or DelegateDeclarationSyntax or NamespaceDeclarationSyntax or FileScopedNamespaceDeclarationSyntax or CatchDeclarationSyntax or IndexerDeclarationSyntax or OperatorDeclarationSyntax or DestructorDeclarationSyntax or ForEachStatementSyntax or FromClauseSyntax or LetClauseSyntax or JoinClauseSyntax or QueryContinuationSyntax or TupleElementSyntax or ConversionOperatorDeclarationSyntax)
            {
                if (node is ForEachStatementSyntax fe && fe.Identifier != tok) { }
                else if (node is FromClauseSyntax fc && fc.Identifier != tok) { }
                else if (node is JoinClauseSyntax jc && jc.Identifier != tok) { }
                else if (node is QueryContinuationSyntax qc && qc.Identifier != tok) { }
                else
                {
                    var decl = model.GetDeclaredSymbol(node);
                    if (decl is not null) { sym = decl; role = "def"; }
                }
            }
            if (sym is null)
            {
                if (node is not SimpleNameSyntax) { return; }
                // `new X(...)` / `[X]`: the identifier names the TYPE but the IDE shows the constructor
                var top = (SyntaxNode)node;
                while (top.Parent is QualifiedNameSyntax q && q.Right == top) top = q;
                while (top.Parent is AliasQualifiedNameSyntax aq && aq.Name == top) top = aq;
                SymbolInfo info;
                if (top.Parent is ObjectCreationExpressionSyntax oc && oc.Type == top) info = model.GetSymbolInfo(oc);
                else if (top.Parent is AttributeSyntax at && at.Name == top) info = model.GetSymbolInfo(at);
                else info = model.GetSymbolInfo(node);
                sym = info.Symbol ?? (info.CandidateSymbols.Length > 0 ? info.CandidateSymbols[0] : null);
                if (sym is null && top.Parent is ObjectCreationExpressionSyntax or AttributeSyntax)
                {
                    var ti = model.GetSymbolInfo(node); // `new T()` on a type parameter, unresolvable attribute ctor: the type itself
                    sym = ti.Symbol ?? (ti.CandidateSymbols.Length > 0 ? ti.CandidateSymbols[0] : null);
                }
                if (sym is null) { sym = model.GetTypeInfo(node).Type; }
                if (sym is null || sym is IErrorTypeSymbol)
                {
                    ex.S.Unresolved++; ex.S.Occurrences++;
                    if (ex.S.UnresolvedSamples.Count < 40) ex.S.UnresolvedSamples.Add($"{rel}:{tok.GetLocation().GetLineSpan().StartLinePosition.Line + 1} {tok.Text}");
                    return;
                }
                role = sym.Kind switch
                {
                    SymbolKind.Method => IsInvoked(node) || sym is IMethodSymbol { MethodKind: MethodKind.Constructor } ? "call" : "ref",
                    SymbolKind.NamedType or SymbolKind.TypeParameter or SymbolKind.ArrayType => "type",
                    SymbolKind.Field or SymbolKind.Property or SymbolKind.Event => "field",
                    SymbolKind.Local or SymbolKind.Parameter or SymbolKind.RangeVariable => "local",
                    SymbolKind.Namespace => node.Ancestors().Any(a => a is UsingDirectiveSyntax) ? "import" : "ref",
                    SymbolKind.Alias => "import",
                    _ => "ref",
                };
            }
            ex.S.Occurrences++;
            sym = Normalize(sym);
            var id = ex.InternL0(sym, comp, rel);
            if (id is null) { ex.S.Unresolved++; return; }
            var name = NameOf(sym);
            var text = tok.Text.StartsWith("@", StringComparison.Ordinal) ? tok.Text[1..] : tok.Text;
            if (text != name)
            {
                ex.S.DroppedNameMismatch++;
                if (ex.S.NameMismatchSamples.Count < 40) ex.S.NameMismatchSamples.Add($"{rel}:{tok.GetLocation().GetLineSpan().StartLinePosition.Line + 1} {tok.Text} -> {name} ({sym.Kind})");
                return;
            }
            ex.S.Resolved++;
            ex.S.Roles[role] = ex.S.Roles.GetValueOrDefault(role) + 1;
            var ls = tok.GetLocation().GetLineSpan();
            Occurrences.Add(new object[] { ls.StartLinePosition.Line, ls.StartLinePosition.Character, tok.Text.Length, id, role });
            if (role == "def") declaredHere.Add(id);
        }

        static bool IsInvoked(SyntaxNode node)
        {
            var p = node.Parent;
            if (p is InvocationExpressionSyntax inv && inv.Expression == node) return true;
            if (p is MemberAccessExpressionSyntax ma && ma.Name == node && ma.Parent is InvocationExpressionSyntax inv2 && inv2.Expression == ma) return true;
            if (p is MemberBindingExpressionSyntax mb && mb.Name == node && mb.Parent is InvocationExpressionSyntax) return true;
            return false;
        }

        public void CollectEnclosing(SyntaxNode root)
        {
            foreach (var d in root.DescendantNodes().Where(n => n is BaseTypeDeclarationSyntax or MethodDeclarationSyntax or ConstructorDeclarationSyntax or PropertyDeclarationSyntax or IndexerDeclarationSyntax or LocalFunctionStatementSyntax or OperatorDeclarationSyntax or ConversionOperatorDeclarationSyntax or EventDeclarationSyntax or DestructorDeclarationSyntax or DelegateDeclarationSyntax))
            {
                var s = model.GetDeclaredSymbol(d);
                if (s is null) continue;
                var id = ex.IdOf(Normalize(s), rel);
                if (id is null || !declaredHere.Contains(id)) continue;
                var span = d.GetLocation().GetLineSpan();
                Enclosing.Add(new object[] { span.StartLinePosition.Line, span.EndLinePosition.Line, id });
            }
        }
    }
}
