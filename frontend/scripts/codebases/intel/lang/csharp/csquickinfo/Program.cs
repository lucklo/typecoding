// csquickinfo — IDE-hover ground truth straight from Roslyn's QuickInfoService (what Visual Studio /
// the Roslyn language server render on hover), for the ctx-eval truth set. Independent of csintel's
// record builder: the hover text, doc id, kind and definition come from Roslyn's own IDE layer.
//
//   csquickinfo <repoRoot> <queries.json> [--sln=<path>] [--tfm=net10.0]
//   queries.json = [{ "file": "src/Serilog/Log.cs", "line": 52, "col": 21 }, …]   (0-based line, UTF-16 col)
//   stdout       = [{ file, line, col, description, doc, symbol, kind, where, defPath, defLine, assembly, ns }, …]
using System.Globalization;
using System.Text.Json;
using Microsoft.Build.Locator;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.MSBuild;
using Microsoft.CodeAnalysis.QuickInfo;

CultureInfo.DefaultThreadCurrentCulture = CultureInfo.InvariantCulture;
CultureInfo.DefaultThreadCurrentUICulture = CultureInfo.InvariantCulture;
CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
CultureInfo.CurrentUICulture = CultureInfo.InvariantCulture;

var repoRoot = Path.GetFullPath(args[0]).TrimEnd('/');
var queries = JsonSerializer.Deserialize<List<Query>>(File.ReadAllText(args[1]))!;
string? Opt(string name) { var p = $"--{name}="; return args.FirstOrDefault(a => a.StartsWith(p, StringComparison.Ordinal))?[p.Length..]; }
var preferredTfm = Opt("tfm") ?? "net10.0";
var dotnetRoot = (Environment.GetEnvironmentVariable("DOTNET_ROOT") ?? "/usr/share/dotnet").TrimEnd('/');
var nugetRoot = (Environment.GetEnvironmentVariable("NUGET_PACKAGES") ?? "").TrimEnd('/');
var sln = Opt("sln") is { } s ? Path.GetFullPath(s)
    : Directory.EnumerateFiles(repoRoot).Where(f => f.EndsWith(".slnx") || f.EndsWith(".sln")).OrderBy(f => f.EndsWith(".slnx") ? 0 : 1).ThenBy(f => f, StringComparer.Ordinal).FirstOrDefault()
    ?? Directory.EnumerateFiles(Path.Combine(repoRoot, "src")).Where(f => f.EndsWith(".slnx") || f.EndsWith(".sln")).OrderBy(f => f, StringComparer.Ordinal).First();

var instances = MSBuildLocator.QueryVisualStudioInstances().ToList();
MSBuildLocator.RegisterInstance(instances.FirstOrDefault(i => i.MSBuildPath.StartsWith(dotnetRoot + "/", StringComparison.Ordinal)) ?? instances.OrderByDescending(i => i.Version).First());

using var ws = MSBuildWorkspace.Create(new Dictionary<string, string> { ["NuGetAudit"] = "false", ["ContinuousIntegrationBuild"] = "true", ["TreatWarningsAsErrors"] = "false" });
var solution = await ws.OpenSolutionAsync(sln);
var outp = new List<object>();
foreach (var group in queries.GroupBy(q => q.file).OrderBy(g => g.Key, StringComparer.Ordinal))
{
    var abs = Path.Combine(repoRoot, group.Key);
    // the same file compiles in N project×TFM projects: prefer the preferred TFM, then the highest netN.0, then the first
    var doc = solution.Projects
        .OrderByDescending(p => p.Name.EndsWith($"({preferredTfm})") ? 1000 : 0).ThenByDescending(p => Rank(p.Name)).ThenBy(p => p.FilePath, StringComparer.Ordinal)
        .SelectMany(p => p.Documents).FirstOrDefault(d => d.FilePath == abs);
    if (doc is null) { foreach (var q in group) outp.Add(new { q.file, q.line, q.col, error = "document not in the solution" }); continue; }
    var text = await doc.GetTextAsync();
    var qi = QuickInfoService.GetService(doc)!;
    var model = await doc.GetSemanticModelAsync();
    var root = await doc.GetSyntaxRootAsync();
    var comp = model!.Compilation;
    foreach (var q in group)
    {
        var offset = text.Lines[q.line].Start + q.col;
        var item = await qi.GetQuickInfoAsync(doc, offset);
        var sections = item?.Sections.ToDictionary(sec => sec.Kind, sec => sec.Text) ?? new();
        var tok = root!.FindToken(offset);
        // `new X(...)`: the hover describes the constructor — bind the creation, like the extractor does
        SyntaxNode top = tok.Parent!;
        while (top.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.QualifiedNameSyntax qn && qn.Right == top) top = qn;
        var bindNode = top.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ObjectCreationExpressionSyntax oc && oc.Type == top ? oc : tok.Parent!;
        var info = model.GetSymbolInfo(bindNode);
        var sym = info.Symbol ?? (info.CandidateSymbols.Length > 0 ? info.CandidateSymbols[0] : null) ?? model.GetDeclaredSymbol(tok.Parent!);
        if (sym is null && tok.Parent?.Parent is { } pp) { var i2 = model.GetSymbolInfo(pp); sym = i2.Symbol ?? model.GetDeclaredSymbol(pp); }
        if (sym is IAliasSymbol al) sym = al.Target;
        if (sym is IMethodSymbol { ReducedFrom: not null } red) sym = red.ReducedFrom;
        var orig = sym?.OriginalDefinition ?? sym;
        var def = orig?.Locations.Where(l => l.IsInSource).OrderBy(l => l.SourceTree?.FilePath, StringComparer.Ordinal).FirstOrDefault();
        string where = "other"; string? defPath = null; int? defLine = null; string? assembly = orig?.ContainingAssembly?.Name;
        if (def is not null)
        {
            where = "corpus";
            var p = def.SourceTree!.FilePath;
            defPath = p.StartsWith(repoRoot + "/") ? p[(repoRoot.Length + 1)..] : Path.GetFileName(p);
            defLine = def.GetLineSpan().StartLinePosition.Line + 1;
        }
        else if (orig?.ContainingAssembly is { } asm)
        {
            var fp = (comp.GetMetadataReference(asm) as PortableExecutableReference)?.FilePath ?? "";
            if (fp.StartsWith(dotnetRoot + "/") && fp.Contains("/packs/")) { where = "stdlib"; var parts = fp[(dotnetRoot.Length + 1)..].Split('/'); defPath = $"$DOTNET_PACKS/{parts[1]}/{parts[2]}/{Path.GetFileName(fp)}"; }
            else if (nugetRoot.Length > 0 && fp.StartsWith(nugetRoot + "/")) { var parts = fp[(nugetRoot.Length + 1)..].Split('/'); where = parts[0] is "microsoft.netcore.app.ref" or "netstandard.library" or "microsoft.aspnetcore.app.ref" ? "stdlib" : "external"; defPath = $"$NUGET/{parts[0]}@{parts[1]}/{string.Join('/', parts[2..])}"; }
            else if (orig is INamespaceSymbol) { where = "other"; defPath = orig.ToDisplayString(); }
            else { defPath = fp.Length > 0 ? Path.GetFileName(fp) : asm.Name; }
        }
        var ns = orig is INamespaceSymbol nss ? nss.ToDisplayString() : orig?.ContainingNamespace is { IsGlobalNamespace: false } cns ? cns.ToDisplayString() : null;
        outp.Add(new
        {
            q.file, q.line, q.col,
            token = tok.Text,
            description = sections.GetValueOrDefault(QuickInfoSectionKinds.Description),
            doc = sections.GetValueOrDefault(QuickInfoSectionKinds.DocumentationComments),
            returnsDoc = sections.GetValueOrDefault(QuickInfoSectionKinds.ReturnsDocumentationComments),
            symbol = orig?.GetDocumentationCommentId(),
            roslynKind = orig?.Kind.ToString(),
            typeKind = (orig as INamedTypeSymbol)?.TypeKind.ToString(),
            methodKind = (orig as IMethodSymbol)?.MethodKind.ToString(),
            isConst = (orig as IFieldSymbol)?.IsConst ?? (orig as ILocalSymbol)?.IsConst,
            where, defPath, defLine, assembly, ns,
        });
    }
}
Console.WriteLine(JsonSerializer.Serialize(outp, new JsonSerializerOptions { WriteIndented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping, DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull }));

static int Rank(string name)
{
    var i = name.LastIndexOf('(');
    if (i < 0 || !name.EndsWith(")")) return 0;
    var tfm = name[(i + 1)..^1];
    if (tfm.StartsWith("net") && tfm.Length >= 6 && char.IsDigit(tfm[3]) && tfm[4] == '.') return 1000 + (tfm[3] - '0') * 10 + (tfm.Contains('-') ? 0 : 1);
    if (tfm.StartsWith("netstandard")) return 500;
    return 100;
}

record Query(string file, int line, int col);
