// gointel — the Go source-set extractor for the typecode.sh intel sidecar
// (intel-spec v1 + v2). One program over go/packages + go/types + go/ast:
// occurrences (def/ref/call/type/field/import/local), kinds, structured
// signatures (params/returns/receiver/type params with resolvable type parts),
// docs (corpus from the loaded syntax, stdlib/external by a lazy re-parse of
// the declaring file, predeclared identifiers from $GOROOT/src/builtin), type
// shapes with declared AND promoted members, origin (corpus / stdlib · goX /
// external · module@version) and pkg.go.dev urls.
//
//	gointel -root <clone> [-dir <module dir>] [-goos linux] [-goarch amd64]
//	        [-files <list>] [-goflags "-mod=vendor"] [-tests=true] -out <json> [patterns...]
//
// Determinism / portability contract (the sidecar must be byte-identical on
// macOS and Linux): the caller fixes GOOS/GOARCH (the adapter always passes
// them; the host's values are never used), CGO_ENABLED=0 is forced so no C
// toolchain output can leak in, GOROOT/GOVERSION come from the `go` on PATH
// (GOTOOLCHAIN=local), every path is made repo-relative / module-relative /
// GOROOT-relative, all slices are sorted, JSON map keys are sorted by
// encoding/json, and nothing time- or host-dependent is written.
//
// Output (one JSON document):
//
//	{ "tool": "gointel <version>", "go": "go1.27.0", "goos": "...", "goarch": "...",
//	  "module": "<module path>", "files": [ { "path", "symbols": [ids], "occurrences": [...], "enclosing": [...] } ],
//	  "symbols": { "<id>": { id, kind, name, qualifiedName, signature, doc, def, sig, type, declaredType, exported } },
//	  "stats": { ... } }
//
// Symbol ids are package-path based and version-free, so records from
// several module / GOOS passes merge by id:
//
//	go:<pkgpath>.<Name>        var/const      go:<pkgpath>.<Name>()       func
//	go:<pkgpath>.<Type>#       type           go:<pkgpath>.<Type>#.<M>()  method
//	go:<pkgpath>.<Type>#.<f>   field          go:pkg:<pkgpath>            package
//	go:builtin.<name>          universe       local:<pkgpath>/<file>:<line>:<col>:<name>[:<type>]
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf16"

	"golang.org/x/tools/go/packages"
)

const version = "0.1.0"

/* ------------------------------ output shape ------------------------------ */

type Def struct {
	Where   string `json:"where"` // corpus | stdlib | external
	Path    string `json:"path,omitempty"`
	Line    int    `json:"line,omitempty"`
	Pkg     string `json:"pkg,omitempty"`
	Module  string `json:"module,omitempty"`
	Version string `json:"version,omitempty"`
	URL     string `json:"url,omitempty"`
}
type Part struct {
	Text   string `json:"text"`
	Symbol string `json:"symbol"`
	At     [2]int `json:"at"`
}
type TypeRef struct {
	Text   string `json:"text"`
	Symbol string `json:"symbol,omitempty"`
	Parts  []Part `json:"parts,omitempty"`
}
type Param struct {
	Name     string   `json:"name,omitempty"`
	Type     *TypeRef `json:"type,omitempty"`
	Variadic bool     `json:"variadic,omitempty"`
}
type Sig struct {
	Keyword    string   `json:"keyword"`
	Receiver   *Param   `json:"receiver,omitempty"`
	TypeParams []string `json:"typeParams,omitempty"`
	Params     []Param  `json:"params"`
	Returns    []Param  `json:"returns"`
}
type Member struct {
	Name     string   `json:"name"`
	Kind     string   `json:"kind"` // field | method | embedded
	Type     *TypeRef `json:"type,omitempty"`
	SigText  string   `json:"sigText,omitempty"`
	Sig      *Sig     `json:"sig,omitempty"`
	Doc      string   `json:"doc,omitempty"`
	Symbol   string   `json:"symbol,omitempty"`
	Exported bool     `json:"exported"`
}
type TypeInfo struct {
	Shape       string    `json:"shape"`
	Underlying  *TypeRef  `json:"underlying,omitempty"`
	Extends     []TypeRef `json:"extends,omitempty"`
	TypeParams  []string  `json:"typeParams,omitempty"`
	Members     []Member  `json:"members"`
	MemberTotal int       `json:"memberTotal"`
}
type Symbol struct {
	ID            string    `json:"id"`
	Kind          string    `json:"kind"`
	Name          string    `json:"name"`
	QualifiedName string    `json:"qualifiedName,omitempty"`
	Signature     string    `json:"signature"`
	Doc           []string  `json:"doc,omitempty"`
	Def           Def       `json:"def"`
	Sig           *Sig      `json:"sig,omitempty"`
	Type          *TypeInfo `json:"type,omitempty"`
	DeclaredType  *TypeRef  `json:"declaredType,omitempty"`
	Exported      bool      `json:"exported"`
	// deep: the record was (or became) directly referenced by a served file
	// and had its structure targets + members registered (never serialised)
	deep bool
}
type Occ struct {
	Line int    `json:"line"`
	Col  int    `json:"col"`
	Len  int    `json:"len"`
	Sym  string `json:"sym"`
	Role string `json:"role"`
}
type Encl struct {
	Line    int    `json:"line"`
	EndLine int    `json:"endLine"`
	Sym     string `json:"sym"`
}
type FileOut struct {
	Path        string   `json:"path"`
	Symbols     []string `json:"symbols"`
	Occurrences []Occ    `json:"occurrences"`
	Enclosing   []Encl   `json:"enclosing"`
}
type Out struct {
	Tool    string             `json:"tool"`
	Go      string             `json:"go"`
	GOOS    string             `json:"goos"`
	GOARCH  string             `json:"goarch"`
	Module  string             `json:"module"`
	Files   []FileOut          `json:"files"`
	Symbols map[string]*Symbol `json:"symbols"`
	Stats   map[string]int     `json:"stats"`
}

/* ------------------------------- globals --------------------------------- */

var (
	fset          *token.FileSet
	goroot        string
	goversion     string
	repoRoot      string
	modcache      string
	pkgByPath     = map[string]*packages.Package{}
	symbols       = map[string]*Symbol{}
	fieldOwner    = map[*types.Var]string{}
	fieldOwnerObj = map[*types.Var]*types.TypeName{}
	ownersDone    = map[*types.Package]bool{}
	docCache      = map[string]map[string]string{}
	stats         = map[string]int{}
)

func main() {
	root := flag.String("root", "", "repo root (paths are made relative to it)")
	dir := flag.String("dir", "", "module dir (default: root)")
	goos := flag.String("goos", "linux", "GOOS of this pass (fixed by the caller, never the host's)")
	goarch := flag.String("goarch", "amd64", "GOARCH of this pass")
	tests := flag.Bool("tests", true, "include _test.go files ([pkg.test] variants)")
	filesList := flag.String("files", "", "file with repo-relative paths (one per line): emit records only for these")
	out := flag.String("out", "", "output JSON (default stdout)")
	goflags := flag.String("goflags", "", "GOFLAGS override (default: -mod=mod -modfile=<copy of go.mod>; vendored modules: -mod=vendor)")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Printf("gointel %s\n", version)
		return
	}
	if *root == "" {
		fail(fmt.Errorf("-root is required"))
	}
	var err error
	repoRoot, err = filepath.Abs(*root)
	if err != nil {
		fail(err)
	}
	modDir := repoRoot
	if *dir != "" {
		if modDir, err = filepath.Abs(*dir); err != nil {
			fail(err)
		}
	}
	patterns := flag.Args()
	if len(patterns) == 0 {
		patterns = []string{"./..."}
	}

	// toolchain facts from the `go` on PATH (the adapter puts the pinned one first)
	baseEnv := append(os.Environ(), "GOTOOLCHAIN=local", "CGO_ENABLED=0", "GOOS="+*goos, "GOARCH="+*goarch)
	goroot = goEnv(baseEnv, "GOROOT")
	goversion = goEnv(baseEnv, "GOVERSION")
	modcache = goEnv(baseEnv, "GOMODCACHE")
	if goroot == "" || goversion == "" {
		fail(fmt.Errorf("cannot read GOROOT/GOVERSION from `go env`"))
	}
	loadBuiltins()

	// never write the clone: a stale go.sum at the pinned SHA would otherwise be rewritten
	gf := *goflags
	if gf == "" {
		if _, err := os.Stat(filepath.Join(modDir, "vendor", "modules.txt")); err == nil {
			gf = "-mod=vendor"
		} else {
			tmp, err := os.MkdirTemp("", "gointel-mod")
			if err != nil {
				fail(err)
			}
			defer os.RemoveAll(tmp)
			b, err := os.ReadFile(filepath.Join(modDir, "go.mod"))
			if err != nil {
				fail(err)
			}
			modCopy := filepath.Join(tmp, "go.mod")
			if err := os.WriteFile(modCopy, b, 0o644); err != nil {
				fail(err)
			}
			if s, err := os.ReadFile(filepath.Join(modDir, "go.sum")); err == nil {
				_ = os.WriteFile(filepath.Join(tmp, "go.sum"), s, 0o644)
			}
			gf = "-mod=mod -modfile=" + modCopy
		}
	}
	env := append(baseEnv, "GOFLAGS="+gf)

	var only map[string]bool
	if *filesList != "" {
		b, err := os.ReadFile(*filesList)
		if err != nil {
			fail(err)
		}
		only = map[string]bool{}
		for _, l := range strings.Split(string(b), "\n") {
			if l = strings.TrimSpace(l); l != "" {
				only[l] = true
			}
		}
	}

	fset = token.NewFileSet()
	cfg := &packages.Config{
		Fset: fset,
		Mode: packages.NeedName | packages.NeedFiles | packages.NeedCompiledGoFiles | packages.NeedImports |
			packages.NeedTypes | packages.NeedSyntax | packages.NeedTypesInfo | packages.NeedModule | packages.NeedTypesSizes,
		Dir:   modDir,
		Env:   env,
		Tests: *tests,
	}
	pkgs, err := packages.Load(cfg, patterns...)
	if err != nil {
		fail(err)
	}
	// every reachable package (Module info of export-data deps)
	packages.Visit(pkgs, nil, func(p *packages.Package) {
		if _, ok := pkgByPath[p.PkgPath]; !ok || strings.Contains(p.ID, ".test]") {
			pkgByPath[p.PkgPath] = p
		}
	})
	// one owner per file: the [pkg.test] variant wins (it sees the _test.go files)
	fileOwner := map[string]*packages.Package{}
	for _, p := range pkgs {
		if strings.HasSuffix(p.ID, ".test") {
			continue
		}
		for _, e := range p.Errors {
			stats["pkgErrors"]++
			fmt.Fprintln(os.Stderr, "pkgerr:", p.ID, e)
		}
		if p.IllTyped {
			stats["illTyped"]++
		}
		for _, f := range p.CompiledGoFiles {
			if !strings.HasPrefix(f, repoRoot+string(filepath.Separator)) {
				continue // cgo/generated output outside the clone (none with CGO_ENABLED=0)
			}
			if only != nil && !only[relPath(f)] {
				continue
			}
			if cur, ok := fileOwner[f]; !ok || (!strings.Contains(cur.ID, "[") && strings.Contains(p.ID, "[")) {
				fileOwner[f] = p
			}
		}
	}
	res := &Out{Tool: "gointel " + version, Go: goversion, GOOS: *goos, GOARCH: *goarch, Symbols: symbols, Stats: stats, Files: []FileOut{}}
	if len(pkgs) > 0 && pkgs[0].Module != nil {
		res.Module = pkgs[0].Module.Path
	}
	// corpus docs + field owners from the loaded syntax
	for _, p := range pkgs {
		if strings.HasSuffix(p.ID, ".test") || p.Types == nil {
			continue
		}
		collectFieldOwners(p.Types)
		for _, f := range p.Syntax {
			collectDocs(f)
		}
	}
	files := make([]string, 0, len(fileOwner))
	for f := range fileOwner {
		files = append(files, f)
	}
	sort.Strings(files)
	for _, f := range files {
		p := fileOwner[f]
		var af *ast.File
		for _, s := range p.Syntax {
			if fset.File(s.Pos()).Name() == f {
				af = s
			}
		}
		if af == nil {
			continue
		}
		res.Files = append(res.Files, processFile(p, af, f))
	}
	sort.Slice(res.Files, func(i, j int) bool { return res.Files[i].Path < res.Files[j].Path })
	stats["files"] = len(res.Files)
	stats["symbols"] = len(symbols)

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(res); err != nil {
		fail(err)
	}
	if *out == "" {
		os.Stdout.Write(buf.Bytes())
	} else if err := os.WriteFile(*out, buf.Bytes(), 0o644); err != nil {
		fail(err)
	}
	fmt.Fprintf(os.Stderr, "gointel: %s goos=%s files=%d symbols=%d stats=%v\n", res.Module, *goos, len(res.Files), len(symbols), stats)
	if stats["pkgErrors"] > 0 {
		os.Exit(2)
	}
}

func fail(err error) { fmt.Fprintln(os.Stderr, "gointel:", err); os.Exit(1) }

func goEnv(env []string, key string) string {
	cmd := exec.Command("go", "env", key)
	cmd.Env = env
	b, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func relPath(abs string) string {
	return filepath.ToSlash(strings.TrimPrefix(abs, repoRoot+string(filepath.Separator)))
}

/* --------------------------------- docs ---------------------------------- */

func collectFieldOwners(p *types.Package) {
	if p == nil || ownersDone[p] {
		return
	}
	ownersDone[p] = true
	sc := p.Scope()
	for _, n := range sc.Names() {
		tn, ok := sc.Lookup(n).(*types.TypeName)
		if !ok || tn.IsAlias() {
			continue
		}
		st, ok := tn.Type().Underlying().(*types.Struct)
		if !ok {
			continue
		}
		for i := 0; i < st.NumFields(); i++ {
			f := st.Field(i)
			// `type tickMsg time.Time` shares time.Time's field objects: a type
			// owns only fields declared in its own package, and of several
			// candidates there (`type B A`) the nearest declaration before the
			// field wins — deterministic regardless of processing order.
			if f.Pkg() != tn.Pkg() || f.Pos() < tn.Pos() {
				continue
			}
			if cur, ok := fieldOwnerObj[f]; ok && cur.Pos() > tn.Pos() {
				continue
			}
			fieldOwnerObj[f] = tn
			fieldOwner[f] = symID(tn)
		}
	}
}

func collectDocs(f *ast.File) {
	fname := fset.File(f.Pos()).Name()
	m := docCache[fname]
	if m == nil {
		m = map[string]string{}
		docCache[fname] = m
	}
	collectDocsAST(fset, f, m)
}

// docs keyed by "line:col" of the declaring identifier, plus "L<line>" for
// export-data positions (which point at column 1 of the declaration line)
func collectDocsAST(fs *token.FileSet, f *ast.File, m map[string]string) {
	key := func(id *ast.Ident) string {
		ps := fs.Position(id.Pos())
		return fmt.Sprintf("%d:%d", ps.Line, ps.Column)
	}
	put := func(id *ast.Ident, cg *ast.CommentGroup) {
		if id != nil && cg != nil {
			m[key(id)] = cg.Text()
			lk := fmt.Sprintf("L%d", fs.Position(id.Pos()).Line)
			if _, ok := m[lk]; !ok {
				m[lk] = cg.Text()
			}
		}
	}
	for _, d := range f.Decls {
		switch d := d.(type) {
		case *ast.FuncDecl:
			put(d.Name, d.Doc)
		case *ast.GenDecl:
			for _, sp := range d.Specs {
				switch sp := sp.(type) {
				case *ast.TypeSpec:
					doc := sp.Doc
					if doc == nil {
						doc = d.Doc
					}
					put(sp.Name, doc)
					var fields *ast.FieldList
					switch t := sp.Type.(type) {
					case *ast.StructType:
						fields = t.Fields
					case *ast.InterfaceType:
						fields = t.Methods
					}
					if fields != nil {
						for _, fl := range fields.List {
							fd := fl.Doc
							if fd == nil {
								fd = fl.Comment
							}
							for _, n := range fl.Names {
								put(n, fd)
							}
						}
					}
				case *ast.ValueSpec:
					doc := sp.Doc
					if doc == nil {
						doc = sp.Comment
					}
					if doc == nil {
						doc = d.Doc
					}
					for _, n := range sp.Names {
						put(n, doc)
					}
				}
			}
		}
	}
}

func docOf(obj types.Object) string {
	if obj == nil || !obj.Pos().IsValid() {
		return ""
	}
	ps := fset.Position(obj.Pos())
	ps.Filename = expandGoroot(ps.Filename)
	m, ok := docCache[ps.Filename]
	if !ok {
		m = map[string]string{}
		docCache[ps.Filename] = m
		fs := token.NewFileSet()
		if af, err := parser.ParseFile(fs, ps.Filename, nil, parser.ParseComments|parser.SkipObjectResolution); err == nil {
			collectDocsAST(fs, af, m)
			stats["depFilesParsed"]++
		}
	}
	if d, ok := m[fmt.Sprintf("%d:%d", ps.Line, ps.Column)]; ok {
		return d
	}
	if ps.Column == 1 {
		return m[fmt.Sprintf("L%d", ps.Line)]
	}
	return ""
}

func docLines(s string) []string {
	s = strings.TrimRight(s, "\n")
	if strings.TrimSpace(s) == "" {
		return nil
	}
	out := strings.Split(s, "\n")
	for i := range out {
		out[i] = strings.TrimRight(out[i], " \t\r")
	}
	if len(out) > 12 {
		out = out[:12]
	}
	return out
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return s
}

/* ------------------------------ ids / origin ----------------------------- */

func pkgPathOf(obj types.Object) string {
	if obj.Pkg() == nil {
		return "builtin"
	}
	return obj.Pkg().Path()
}

func symID(obj types.Object) string {
	switch o := obj.(type) {
	case *types.PkgName:
		if o.Name() != o.Imported().Name() { // `import tea "…/bubbletea/v2"`: the alias is its own record
			return "go:pkg:" + o.Imported().Path() + " as " + o.Name()
		}
		return "go:pkg:" + o.Imported().Path()
	case *types.Func:
		sig := o.Signature()
		if sig != nil && sig.Recv() != nil {
			if rn := namedOf(sig.Recv().Type()); rn != nil {
				return symID(rn.Obj()) + "." + o.Name() + "()"
			}
			return localID(o) // method of an unnamed (interface literal) receiver
		}
		if o.Pkg() == nil {
			return "go:builtin." + o.Name()
		}
		if (o.Parent() != nil && o.Parent() != o.Pkg().Scope()) || o.Name() == "init" {
			return localID(o)
		}
		return "go:" + o.Pkg().Path() + "." + o.Name() + "()"
	case *types.Var:
		if o.IsField() {
			if owner, ok := fieldOwner[o]; ok {
				return owner + "." + o.Name()
			}
			collectFieldOwners(o.Pkg()) // export-data package: owners on demand
			if owner, ok := fieldOwner[o]; ok {
				return owner + "." + o.Name()
			}
			return localID(o) // field of an anonymous / function-local struct
		}
		if o.Pkg() != nil && o.Parent() == o.Pkg().Scope() {
			return "go:" + o.Pkg().Path() + "." + o.Name()
		}
		return localID(o)
	case *types.TypeName:
		if o.Pkg() == nil {
			return "go:builtin." + o.Name()
		}
		if o.Parent() != nil && o.Parent() != o.Pkg().Scope() {
			return localID(o)
		}
		return "go:" + o.Pkg().Path() + "." + o.Name() + "#"
	case *types.Const:
		if o.Pkg() == nil {
			return "go:builtin." + o.Name()
		}
		if o.Parent() != nil && o.Parent() != o.Pkg().Scope() {
			return localID(o)
		}
		return "go:" + o.Pkg().Path() + "." + o.Name()
	case *types.Builtin:
		return "go:builtin." + o.Name()
	case *types.Nil:
		return "go:builtin.nil"
	case *types.Label:
		return localID(o)
	}
	return localID(obj)
}

func localID(obj types.Object) string {
	ps := fset.Position(obj.Pos())
	suffix := ""
	if v, ok := obj.(*types.Var); ok && !v.IsField() {
		suffix = ":" + types.TypeString(v.Type(), nil) // type-switch implicits share one ident position
	}
	return fmt.Sprintf("local:%s/%s:%d:%d:%s%s", pkgPathOf(obj), filepath.Base(ps.Filename), ps.Line, ps.Column, obj.Name(), suffix)
}

func namedOf(t types.Type) *types.Named {
	for {
		switch x := t.(type) {
		case *types.Pointer:
			t = x.Elem()
		case *types.Named:
			return x
		case *types.Alias:
			t = types.Unalias(x)
		default:
			return nil
		}
	}
}

func expandGoroot(fn string) string {
	if strings.HasPrefix(fn, "$GOROOT/") {
		return goroot + fn[len("$GOROOT"):]
	}
	return fn
}

func defOf(obj types.Object) Def {
	if obj.Pkg() == nil {
		return Def{Where: "stdlib", Pkg: "builtin", Path: "builtin/builtin.go", Line: builtinDecls[obj.Name()].Line, Module: "std", Version: goversion}
	}
	d := Def{Pkg: obj.Pkg().Path()}
	if !obj.Pos().IsValid() {
		d.Where = "external"
		return d
	}
	ps := fset.Position(obj.Pos())
	d.Line = ps.Line
	fn := expandGoroot(ps.Filename)
	p := pkgByPath[obj.Pkg().Path()]
	switch {
	case strings.HasPrefix(fn, repoRoot+string(filepath.Separator)):
		d.Where = "corpus"
		d.Path = relPath(fn)
		if p != nil && p.Module != nil {
			d.Module = p.Module.Path
		}
	case strings.HasPrefix(fn, goroot+string(filepath.Separator)):
		d.Where = "stdlib"
		d.Path = filepath.ToSlash(strings.TrimPrefix(fn, filepath.Join(goroot, "src")+string(filepath.Separator)))
		d.Module = "std"
		d.Version = goversion
	default:
		d.Where = "external"
		if p != nil && p.Module != nil {
			m := p.Module
			if m.Replace != nil {
				m = m.Replace
			}
			d.Module = m.Path
			d.Version = m.Version
			if m.Dir != "" && strings.HasPrefix(fn, m.Dir+string(filepath.Separator)) {
				d.Path = m.Path + "@" + m.Version + "/" + filepath.ToSlash(strings.TrimPrefix(fn, m.Dir+string(filepath.Separator)))
			}
		}
		if d.Path == "" && modcache != "" && strings.HasPrefix(fn, modcache+string(filepath.Separator)) {
			d.Path = filepath.ToSlash(strings.TrimPrefix(fn, modcache+string(filepath.Separator)))
		}
		if d.Path == "" {
			// a file outside the clone, GOROOT and the module cache (cannot
			// happen with CGO_ENABLED=0; keep it host-independent anyway)
			d.Path = "generated/" + filepath.Base(fn)
			d.Line = 0
			stats["generated"]++
		}
	}
	return d
}

func defOfPkg(p *types.Package) Def {
	d := Def{Pkg: p.Path()}
	pp := pkgByPath[p.Path()]
	if pp == nil {
		d.Where = "external"
		return d
	}
	if pp.Module == nil {
		d.Where = "stdlib"
		d.Module = "std"
		d.Version = goversion
		d.Path = p.Path()
		return d
	}
	m := pp.Module
	if m.Replace != nil {
		m = m.Replace
	}
	if strings.HasPrefix(m.Dir, repoRoot) {
		d.Where = "corpus"
	} else {
		d.Where = "external"
		d.Version = m.Version
	}
	d.Module = m.Path
	if len(pp.CompiledGoFiles) > 0 && m.Dir != "" {
		files := append([]string(nil), pp.CompiledGoFiles...)
		sort.Strings(files)
		if d.Where == "corpus" {
			// the package "definition" = its doc.go (or first file) at the package clause
			pick := files[0]
			for _, f := range files {
				if filepath.Base(f) == "doc.go" {
					pick = f
					break
				}
			}
			d.Path = relPath(pick)
			for _, af := range pp.Syntax {
				if fset.File(af.Pos()).Name() == pick {
					d.Line = fset.Position(af.Package).Line
				}
			}
			return d
		}
		rel := filepath.ToSlash(strings.TrimPrefix(filepath.Dir(files[0]), m.Dir))
		rel = strings.TrimPrefix(rel, "/")
		if rel == "" {
			d.Path = m.Path + "@" + m.Version
		} else {
			d.Path = m.Path + "@" + m.Version + "/" + rel
		}
	}
	return d
}

// pkg.go.dev url, deterministic from (import path, version, kind, names).
func urlOf(sym *Symbol, recv string) string {
	d := &sym.Def
	if d.Pkg == "" {
		return ""
	}
	base := "https://pkg.go.dev/" + d.Pkg
	if d.Where == "external" && d.Version != "" {
		base += "@" + d.Version
	}
	switch sym.Kind {
	case "package":
		return base
	case "method", "field":
		if recv != "" {
			return base + "#" + recv + "." + sym.Name
		}
	}
	return base + "#" + sym.Name
}

/* -------------------------- type text with parts ------------------------- */

type tw struct {
	sb    strings.Builder
	parts []Part
	pkg   *types.Package
}

func (w *tw) named(obj *types.TypeName) {
	name := obj.Name()
	if obj.Pkg() != nil && obj.Pkg() != w.pkg {
		name = obj.Pkg().Name() + "." + name
	}
	start := utf16Len(w.sb.String())
	w.sb.WriteString(name)
	id := symID(obj)
	typeNameByID[id] = obj
	w.parts = append(w.parts, Part{Text: name, Symbol: id, At: [2]int{start, start + utf16Len(name)}})
}

func (w *tw) write(t types.Type) {
	switch x := t.(type) {
	case *types.Basic:
		if x.Info()&types.IsUntyped == 0 {
			if tn, ok := types.Universe.Lookup(x.Name()).(*types.TypeName); ok {
				w.named(tn) // predeclared type: resolvable to its builtin.go record
				return
			}
		}
		w.sb.WriteString(x.Name())
	case *types.Named:
		w.named(x.Obj())
		if ta := x.TypeArgs(); ta != nil && ta.Len() > 0 {
			w.sb.WriteString("[")
			for i := 0; i < ta.Len(); i++ {
				if i > 0 {
					w.sb.WriteString(", ")
				}
				w.write(ta.At(i))
			}
			w.sb.WriteString("]")
		}
	case *types.Alias:
		w.named(x.Obj())
	case *types.Pointer:
		w.sb.WriteString("*")
		w.write(x.Elem())
	case *types.Slice:
		w.sb.WriteString("[]")
		w.write(x.Elem())
	case *types.Array:
		fmt.Fprintf(&w.sb, "[%d]", x.Len())
		w.write(x.Elem())
	case *types.Map:
		w.sb.WriteString("map[")
		w.write(x.Key())
		w.sb.WriteString("]")
		w.write(x.Elem())
	case *types.Chan:
		switch x.Dir() {
		case types.SendOnly:
			w.sb.WriteString("chan<- ")
		case types.RecvOnly:
			w.sb.WriteString("<-chan ")
		default:
			w.sb.WriteString("chan ")
		}
		w.write(x.Elem())
	case *types.Signature:
		w.sb.WriteString("func")
		w.sig(x)
	case *types.TypeParam:
		w.sb.WriteString(x.Obj().Name())
	case *types.Tuple:
		w.sb.WriteString("(")
		for i := 0; i < x.Len(); i++ {
			if i > 0 {
				w.sb.WriteString(", ")
			}
			w.write(x.At(i).Type())
		}
		w.sb.WriteString(")")
	default: // struct/interface literals, unions: verbatim, qualified by package name
		w.sb.WriteString(types.TypeString(t, func(p *types.Package) string {
			if p == w.pkg {
				return ""
			}
			return p.Name()
		}))
	}
}

func (w *tw) sig(s *types.Signature) {
	w.sb.WriteString("(")
	for i := 0; i < s.Params().Len(); i++ {
		if i > 0 {
			w.sb.WriteString(", ")
		}
		p := s.Params().At(i)
		if p.Name() != "" {
			w.sb.WriteString(p.Name() + " ")
		}
		if s.Variadic() && i == s.Params().Len()-1 {
			w.sb.WriteString("...")
			w.write(p.Type().(*types.Slice).Elem())
		} else {
			w.write(p.Type())
		}
	}
	w.sb.WriteString(")")
	if s.Results().Len() == 1 && s.Results().At(0).Name() == "" {
		w.sb.WriteString(" ")
		w.write(s.Results().At(0).Type())
	} else if s.Results().Len() > 0 {
		w.sb.WriteString(" (")
		for i := 0; i < s.Results().Len(); i++ {
			if i > 0 {
				w.sb.WriteString(", ")
			}
			r := s.Results().At(i)
			if r.Name() != "" {
				w.sb.WriteString(r.Name() + " ")
			}
			w.write(r.Type())
		}
		w.sb.WriteString(")")
	}
}

func typeRef(t types.Type, from *types.Package) *TypeRef {
	w := &tw{pkg: from}
	w.write(t)
	r := &TypeRef{Text: w.sb.String(), Parts: w.parts}
	if len(w.parts) > 0 {
		r.Symbol = w.parts[0].Symbol
	}
	if len(r.Parts) == 1 && r.Parts[0].Symbol == r.Symbol && r.Parts[0].At[0] == 0 && r.Parts[0].At[1] == utf16Len(r.Text) {
		r.Parts = nil
	}
	return r
}

func utf16Len(s string) int { return len(utf16.Encode([]rune(s))) }

func typeParamsText(tp *types.TypeParamList, from *types.Package) []string {
	if tp == nil || tp.Len() == 0 {
		return nil
	}
	var out []string
	for i := 0; i < tp.Len(); i++ {
		p := tp.At(i)
		out = append(out, p.Obj().Name()+" "+typeRef(p.Constraint(), from).Text)
	}
	return out
}

func structuredSig(s *types.Signature, from *types.Package) *Sig {
	out := &Sig{Keyword: "func", Params: []Param{}, Returns: []Param{}}
	if r := s.Recv(); r != nil {
		out.Receiver = &Param{Name: r.Name(), Type: typeRef(r.Type(), from)}
	}
	out.TypeParams = typeParamsText(s.TypeParams(), from)
	if s.RecvTypeParams() != nil && s.RecvTypeParams().Len() > 0 {
		out.TypeParams = typeParamsText(s.RecvTypeParams(), from)
	}
	for i := 0; i < s.Params().Len(); i++ {
		p := s.Params().At(i)
		pr := Param{Name: p.Name()}
		if s.Variadic() && i == s.Params().Len()-1 {
			pr.Variadic = true // the UI renders the "…"; the type is the element type
			pr.Type = typeRef(p.Type().(*types.Slice).Elem(), from)
		} else {
			pr.Type = typeRef(p.Type(), from)
		}
		out.Params = append(out.Params, pr)
	}
	for i := 0; i < s.Results().Len(); i++ {
		r := s.Results().At(i)
		out.Returns = append(out.Returns, Param{Name: r.Name(), Type: typeRef(r.Type(), from)})
	}
	return out
}

func sigText(s *types.Signature, name string, from *types.Package) string {
	w := &tw{pkg: from}
	w.sb.WriteString("func ")
	if r := s.Recv(); r != nil {
		w.sb.WriteString("(")
		if r.Name() != "" {
			w.sb.WriteString(r.Name() + " ")
		}
		w.write(r.Type())
		w.sb.WriteString(") ")
	}
	w.sb.WriteString(name)
	if tp := s.TypeParams(); tp != nil && tp.Len() > 0 {
		w.sb.WriteString("[" + strings.Join(typeParamsText(tp, from), ", ") + "]")
	}
	w.sig(s)
	return w.sb.String()
}

/* ---------------------------- type info (members) ------------------------ */

const memberCap = 60

// typeInfo builds the shape + members of a named type. When `deep`, every
// member gets its own (shallow) symbol record so the panel can drill into it.
func typeInfo(tn *types.TypeName, from *types.Package, deep bool) *TypeInfo {
	t := tn.Type()
	ti := &TypeInfo{Members: []Member{}}
	if a, ok := t.(*types.Alias); ok {
		ti.Shape = "alias"
		ti.Underlying = typeRef(types.Unalias(a), from)
		return ti
	}
	if named, ok := t.(*types.Named); ok {
		ti.TypeParams = typeParamsText(named.TypeParams(), from)
	}
	under := t.Underlying()
	switch u := under.(type) {
	case *types.Struct:
		ti.Shape = "struct"
		for i := 0; i < u.NumFields(); i++ {
			f := u.Field(i)
			if f.Name() == "_" { // blank padding / noCopy markers: not addressable, would duplicate
				continue
			}
			m := Member{Name: f.Name(), Kind: "field", Type: typeRef(f.Type(), from), Exported: f.Exported(), Doc: firstLine(docOf(f))}
			if f.Embedded() {
				m.Kind = "embedded"
				ti.Extends = append(ti.Extends, *typeRef(f.Type(), from))
			}
			if id := symID(f); !strings.HasPrefix(id, "local:") {
				m.Symbol = id
				if deep {
					ensureSymbol(f, false)
				}
			}
			ti.Members = append(ti.Members, m)
		}
	case *types.Interface:
		ti.Shape = "interface"
		for i := 0; i < u.NumEmbeddeds(); i++ {
			ti.Extends = append(ti.Extends, *typeRef(u.EmbeddedType(i), from))
		}
		for i := 0; i < u.NumMethods(); i++ {
			f := u.Method(i)
			s := f.Signature()
			m := Member{Name: f.Name(), Kind: "method", Sig: structuredSig(s, from), SigText: sigText(s, f.Name(), from), Exported: f.Exported(), Doc: firstLine(docOf(f))}
			if id := symID(f); !strings.HasPrefix(id, "local:") {
				m.Symbol = id
				if deep {
					ensureSymbol(f, false)
				}
			}
			ti.Members = append(ti.Members, m)
		}
	case *types.Signature:
		ti.Shape = "function"
		ti.Underlying = typeRef(under, from)
	case *types.Basic:
		ti.Shape = "primitive"
		if tn.Pkg() != nil { // a predeclared type is its own underlying type
			ti.Underlying = typeRef(under, from)
		}
	default:
		ti.Shape = "other"
		ti.Underlying = typeRef(under, from)
	}
	// methods: declared + promoted, via the pointer method set
	if _, isIface := under.(*types.Interface); !isIface {
		seen := map[string]bool{}
		for _, m := range ti.Members {
			seen[m.Name] = true
		}
		ms := types.NewMethodSet(types.NewPointer(t))
		for i := 0; i < ms.Len(); i++ {
			sel := ms.At(i)
			f, ok := sel.Obj().(*types.Func)
			if !ok || seen[f.Name()] {
				continue
			}
			s := f.Signature()
			m := Member{Name: f.Name(), Kind: "method", Sig: structuredSig(s, from), SigText: sigText(s, f.Name(), from), Exported: f.Exported(), Doc: firstLine(docOf(f))}
			if id := symID(f); !strings.HasPrefix(id, "local:") {
				m.Symbol = id
				if deep {
					ensureSymbol(f, false)
				}
			}
			ti.Members = append(ti.Members, m)
		}
	}
	ti.MemberTotal = len(ti.Members)
	sort.SliceStable(ti.Members, func(i, j int) bool {
		a, b := ti.Members[i], ti.Members[j]
		if a.Exported != b.Exported {
			return a.Exported
		}
		return a.Name < b.Name
	})
	if len(ti.Members) > memberCap {
		ti.Members = ti.Members[:memberCap]
	}
	return ti
}

/* -------------------------------- symbols -------------------------------- */

// ensureSymbol registers the record of `obj` (once) and returns its id. A
// `deep` symbol (one with an occurrence in a served file) also registers the
// named types its structure points at (one level, shallow) and its members,
// so type chips and member rows are drillable; shallow records stop there —
// the same one-level bound the shared join applies.
func ensureSymbol(obj types.Object, deep bool) string {
	id := symID(obj)
	if s, ok := symbols[id]; ok {
		if deep && !s.deep {
			s.deep = true
			deepen(obj, s, true)
		}
		return id
	}
	from := obj.Pkg()
	sym := &Symbol{ID: id, Name: obj.Name(), Def: defOf(obj), Exported: obj.Exported(), deep: deep}
	symbols[id] = sym // register first (recursion through member types)
	recv := ""
	switch o := obj.(type) {
	case *types.PkgName:
		sym.Kind = "package"
		sym.QualifiedName = o.Imported().Path()
		sym.Signature = "package " + o.Imported().Name()
		if o.Name() != o.Imported().Name() {
			sym.Signature += " (imported as " + o.Name() + ")"
		}
		sym.Def = defOfPkg(o.Imported())
		if p := pkgByPath[o.Imported().Path()]; p != nil {
			sym.Doc = docLines(pkgDoc(p))
		}
	case *types.Func:
		s := o.Signature()
		if s.Recv() != nil {
			sym.Kind = "method"
			if n := namedOf(s.Recv().Type()); n != nil {
				sym.QualifiedName = "(" + typeRef(s.Recv().Type(), from).Text + ")." + o.Name()
				recv = n.Obj().Name()
			}
		} else {
			sym.Kind = "function"
			if o.Pkg() != nil {
				sym.QualifiedName = o.Pkg().Name() + "." + o.Name()
			}
		}
		sym.Signature = sigText(s, o.Name(), from)
		sym.Sig = structuredSig(s, from)
		sym.Doc = docLines(docOf(o))
	case *types.TypeName:
		sym.Kind = "type"
		if o.Pkg() != nil {
			sym.QualifiedName = o.Pkg().Name() + "." + o.Name()
		}
		if o.IsAlias() {
			sym.Signature = "type " + o.Name() + " = " + typeRef(types.Unalias(o.Type()), from).Text
		} else {
			sym.Signature = "type " + o.Name() + " " + shortUnderlying(o, from)
		}
		sym.Doc = docLines(docOf(o))
		if _, isTP := o.Type().(*types.TypeParam); !isTP {
			sym.Type = typeInfo(o, from, deep)
			switch sym.Type.Shape {
			case "struct":
				sym.Kind = "struct"
			case "interface":
				sym.Kind = "interface"
			}
		}
	case *types.Var:
		sym.Kind = "variable"
		sym.DeclaredType = typeRef(o.Type(), from)
		if o.IsField() {
			sym.Kind = "field"
			sym.Signature = "field " + o.Name() + " " + sym.DeclaredType.Text
			if owner, ok := fieldOwner[o]; ok {
				if ownerSym := symbols[owner]; ownerSym != nil {
					recv = ownerSym.Name
				} else if i := strings.LastIndex(owner, "."); i >= 0 {
					recv = strings.TrimSuffix(owner[i+1:], "#")
				}
				sym.QualifiedName = recv + "." + o.Name()
			}
		} else {
			sym.Signature = "var " + o.Name() + " " + sym.DeclaredType.Text
			if o.Pkg() != nil && o.Parent() == o.Pkg().Scope() {
				sym.QualifiedName = o.Pkg().Name() + "." + o.Name()
			}
		}
		sym.Doc = docLines(docOf(o))
	case *types.Const:
		sym.Kind = "constant"
		sym.DeclaredType = typeRef(o.Type(), from)
		sym.Signature = "const " + o.Name() + " " + sym.DeclaredType.Text + " = " + o.Val().String()
		if o.Pkg() != nil && o.Parent() == o.Pkg().Scope() {
			sym.QualifiedName = o.Pkg().Name() + "." + o.Name()
		}
		sym.Doc = docLines(docOf(o))
	case *types.Builtin:
		sym.Kind = "function"
		sym.Signature = "func " + o.Name() + "(...)"
	case *types.Nil:
		sym.Kind = "constant"
		sym.Signature = "nil"
	case *types.Label:
		sym.Kind = "variable"
		sym.Signature = "label " + o.Name()
	}
	if obj.Pkg() == nil {
		if b, ok := builtinDecls[obj.Name()]; ok {
			sym.Signature = b.Sig
			sym.Doc = docLines(b.Doc)
			if b.Sig2 != nil {
				sym.Sig = b.Sig2
			}
			sym.QualifiedName = "builtin." + obj.Name()
		}
	}
	if !strings.HasPrefix(id, "local:") {
		sym.Def.URL = urlOf(sym, recv)
	}
	if deep {
		deepen(obj, sym, false)
	}
	return id
}

// deepen registers shallow records for the named types a symbol's structure
// names (params, returns, receiver, declared type, underlying, embedded,
// member types), so their chips resolve to a card with members.
func deepen(obj types.Object, sym *Symbol, rebuildType bool) {
	var ids []string
	ref := func(r *TypeRef) {
		if r == nil {
			return
		}
		if r.Symbol != "" {
			ids = append(ids, r.Symbol)
		}
		for _, p := range r.Parts {
			ids = append(ids, p.Symbol)
		}
	}
	sig := func(s *Sig) {
		if s == nil {
			return
		}
		if s.Receiver != nil {
			ref(s.Receiver.Type)
		}
		for i := range s.Params {
			ref(s.Params[i].Type)
		}
		for i := range s.Returns {
			ref(s.Returns[i].Type)
		}
	}
	ref(sym.DeclaredType)
	sig(sym.Sig)
	if t := sym.Type; t != nil {
		ref(t.Underlying)
		for i := range t.Extends {
			ref(&t.Extends[i])
		}
		for i := range t.Members {
			ref(t.Members[i].Type)
			sig(t.Members[i].Sig)
		}
	}
	for _, id := range ids {
		if _, ok := symbols[id]; ok || strings.HasPrefix(id, "local:") {
			continue
		}
		if tn := typeNameByID[id]; tn != nil {
			ensureSymbol(tn, false)
		}
	}
	// a deep type also gets its members registered (typeInfo did that when
	// it was built deep; a record first seen shallow is rebuilt here)
	if tn, ok := obj.(*types.TypeName); ok && sym.Type != nil && rebuildType {
		if _, isTP := tn.Type().(*types.TypeParam); !isTP {
			sym.Type = typeInfo(tn, obj.Pkg(), true)
		}
	}
}

// typeNameByID remembers every *types.TypeName the type writer has seen, so
// deepen can register it without re-walking types.
var typeNameByID = map[string]*types.TypeName{}

func shortUnderlying(o *types.TypeName, from *types.Package) string {
	u := o.Type().Underlying()
	switch x := u.(type) {
	case *types.Struct:
		return fmt.Sprintf("struct{ … %d fields }", x.NumFields())
	case *types.Interface:
		return fmt.Sprintf("interface{ … %d methods }", x.NumMethods())
	}
	return typeRef(u, from).Text
}

func pkgDoc(p *packages.Package) string {
	for _, f := range p.Syntax {
		if f.Doc != nil {
			return f.Doc.Text()
		}
	}
	if len(p.Syntax) == 0 {
		files := append([]string(nil), p.CompiledGoFiles...)
		sort.Strings(files)
		for _, fn := range files {
			fs := token.NewFileSet()
			if af, err := parser.ParseFile(fs, fn, nil, parser.PackageClauseOnly|parser.ParseComments); err == nil && af.Doc != nil {
				return af.Doc.Text()
			}
		}
	}
	return ""
}

/* -------------------------------- per file ------------------------------- */

func processFile(p *packages.Package, af *ast.File, fname string) FileOut {
	src, _ := os.ReadFile(fname)
	lines := strings.Split(string(src), "\n")
	tf := fset.File(af.Pos())
	out := FileOut{Path: relPath(fname), Symbols: []string{}, Occurrences: []Occ{}, Enclosing: []Encl{}}
	used := map[string]bool{}
	inFile := func(pos token.Pos) bool {
		return pos >= token.Pos(tf.Base()) && pos < token.Pos(tf.Base()+tf.Size())
	}
	col16 := func(pos token.Pos) (int, int) {
		ps := tf.Position(pos)
		line := ps.Line - 1
		b := ps.Column - 1
		if line < len(lines) && b <= len(lines[line]) {
			return line, utf16Len(lines[line][:b])
		}
		return line, b
	}
	add := func(id *ast.Ident, obj types.Object, role string) {
		if obj == nil || id.Name == "_" {
			return
		}
		sid := ensureSymbol(obj, true)
		used[sid] = true
		l, c := col16(id.Pos())
		out.Occurrences = append(out.Occurrences, Occ{Line: l, Col: c, Len: utf16Len(id.Name), Sym: sid, Role: role})
	}
	// parameters first (kind must be known before the record is used)
	params := map[types.Object]bool{}
	markParam := func(fl *ast.FieldList) {
		if fl == nil {
			return
		}
		for _, f := range fl.List {
			for _, n := range f.Names {
				if obj := p.TypesInfo.Defs[n]; obj != nil {
					params[obj] = true
				}
			}
		}
	}
	ast.Inspect(af, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.FuncDecl:
			markParam(x.Recv)
		case *ast.FuncType:
			markParam(x.Params)
			markParam(x.Results)
		}
		return true
	})
	for _, id := range sortedIdents(p.TypesInfo.Defs, inFile) {
		obj := p.TypesInfo.Defs[id]
		add(id, obj, "def")
		if params[obj] {
			if s := symbols[symID(obj)]; s != nil {
				s.Kind = "parameter"
			}
		}
	}
	for _, id := range sortedIdents(p.TypesInfo.Uses, inFile) {
		obj := p.TypesInfo.Uses[id]
		role := "ref"
		switch o := obj.(type) {
		case *types.PkgName:
			role = "import"
		case *types.TypeName:
			role = "type"
		case *types.Var:
			if o.IsField() {
				role = "field"
			} else if o.Pkg() != nil && o.Parent() != o.Pkg().Scope() {
				role = "local"
			}
		}
		add(id, obj, role)
		if params[obj] {
			if s := symbols[symID(obj)]; s != nil {
				s.Kind = "parameter"
			}
		}
	}
	// import specs: the quoted path → package symbol
	for _, imp := range af.Imports {
		var obj types.Object
		if imp.Name != nil {
			obj = p.TypesInfo.Defs[imp.Name]
		} else {
			obj = p.TypesInfo.Implicits[imp]
		}
		if pn, ok := obj.(*types.PkgName); ok && pn.Imported() != nil {
			// the quoted path names the PACKAGE (declared name), never the alias
			canon := types.NewPkgName(pn.Pos(), pn.Pkg(), pn.Imported().Name(), pn.Imported())
			sid := ensureSymbol(canon, true)
			used[sid] = true
			l, c := col16(imp.Path.Pos())
			out.Occurrences = append(out.Occurrences, Occ{Line: l, Col: c, Len: utf16Len(imp.Path.Value), Sym: sid, Role: "import"})
		}
	}
	// enclosing declarations
	for _, d := range af.Decls {
		switch d := d.(type) {
		case *ast.FuncDecl:
			if obj := p.TypesInfo.Defs[d.Name]; obj != nil {
				out.Enclosing = append(out.Enclosing, Encl{Line: tf.Position(d.Pos()).Line - 1, EndLine: tf.Position(d.End()).Line - 1, Sym: symID(obj)})
			}
		case *ast.GenDecl:
			for _, sp := range d.Specs {
				if ts, ok := sp.(*ast.TypeSpec); ok {
					if obj := p.TypesInfo.Defs[ts.Name]; obj != nil {
						out.Enclosing = append(out.Enclosing, Encl{Line: tf.Position(ts.Pos()).Line - 1, EndLine: tf.Position(ts.End()).Line - 1, Sym: symID(obj)})
					}
				}
			}
		}
	}
	// call detection: the callee identifier of every CallExpr
	calls := map[token.Pos]bool{}
	ast.Inspect(af, func(n ast.Node) bool {
		if c, ok := n.(*ast.CallExpr); ok {
			switch f := c.Fun.(type) {
			case *ast.Ident:
				calls[f.Pos()] = true
			case *ast.SelectorExpr:
				calls[f.Sel.Pos()] = true
			case *ast.IndexExpr:
				if s, ok := f.X.(*ast.SelectorExpr); ok {
					calls[s.Sel.Pos()] = true
				} else if i, ok := f.X.(*ast.Ident); ok {
					calls[i.Pos()] = true
				}
			case *ast.IndexListExpr:
				if s, ok := f.X.(*ast.SelectorExpr); ok {
					calls[s.Sel.Pos()] = true
				} else if i, ok := f.X.(*ast.Ident); ok {
					calls[i.Pos()] = true
				}
			}
		}
		return true
	})
	for i := range out.Occurrences {
		o := &out.Occurrences[i]
		if o.Role == "ref" || o.Role == "local" || o.Role == "field" {
			pos := tf.LineStart(o.Line+1) + token.Pos(byteCol(lines[o.Line], o.Col))
			if calls[pos] {
				o.Role = "call"
			}
		}
	}
	sort.Slice(out.Occurrences, func(i, j int) bool {
		a, b := out.Occurrences[i], out.Occurrences[j]
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		if a.Col != b.Col {
			return a.Col < b.Col
		}
		if a.Role != b.Role {
			return a.Role < b.Role
		}
		return a.Sym < b.Sym
	})
	sort.SliceStable(out.Enclosing, func(i, j int) bool {
		a, b := out.Enclosing[i], out.Enclosing[j]
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		return a.Sym < b.Sym
	})
	for s := range used {
		out.Symbols = append(out.Symbols, s)
	}
	sort.Strings(out.Symbols)
	return out
}

// sortedIdents: the identifiers of one file from a types.Info map, in source
// order (map iteration order must never influence which record is built first).
func sortedIdents[V types.Object](m map[*ast.Ident]V, inFile func(token.Pos) bool) []*ast.Ident {
	out := make([]*ast.Ident, 0, len(m))
	for id := range m {
		if inFile(id.Pos()) {
			out = append(out, id)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Pos() < out[j].Pos() })
	return out
}

func byteCol(line string, col16 int) int {
	n := 0
	for i, r := range line {
		if n >= col16 {
			return i
		}
		n += len(utf16.Encode([]rune{r}))
	}
	return len(line)
}
