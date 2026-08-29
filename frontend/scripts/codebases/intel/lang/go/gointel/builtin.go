package main

// Predeclared identifiers (universe scope) have no source position in
// go/types. $GOROOT/src/builtin/builtin.go is a real, documented Go file that
// declares every one of them (func append(slice []Type, elems ...Type) []Type,
// type error interface{ Error() string }, const true = 0 == 0, var nil Type …);
// parsing it once gives doc + line + a printable signature deterministically
// (this is exactly what `go doc builtin.<name>` and gopls hover read), plus a
// structured signature for the builtin functions.

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"path/filepath"
	"strings"
)

type builtinDecl struct {
	Doc  string
	Line int
	Sig  string
	Sig2 *Sig
}

var builtinDecls map[string]builtinDecl

func loadBuiltins() {
	builtinDecls = map[string]builtinDecl{}
	fs := token.NewFileSet()
	fn := filepath.Join(goroot, "src", "builtin", "builtin.go")
	af, err := parser.ParseFile(fs, fn, nil, parser.ParseComments)
	if err != nil {
		return
	}
	pr := &printer.Config{Mode: printer.UseSpaces, Tabwidth: 4}
	text := func(n ast.Node) string {
		var b bytes.Buffer
		_ = pr.Fprint(&b, fs, n)
		return strings.Join(strings.Fields(b.String()), " ")
	}
	params := func(fl *ast.FieldList) []Param {
		out := []Param{}
		if fl == nil {
			return out
		}
		for _, f := range fl.List {
			variadic := false
			var ttext string
			if e, ok := f.Type.(*ast.Ellipsis); ok {
				variadic = true
				ttext = text(e.Elt)
			} else {
				ttext = text(f.Type)
			}
			if len(f.Names) == 0 {
				out = append(out, Param{Type: &TypeRef{Text: ttext}, Variadic: variadic})
			}
			for _, n := range f.Names {
				out = append(out, Param{Name: n.Name, Type: &TypeRef{Text: ttext}, Variadic: variadic})
			}
		}
		return out
	}
	for _, d := range af.Decls {
		switch d := d.(type) {
		case *ast.FuncDecl:
			cp := *d
			cp.Body = nil
			cp.Doc = nil
			sig := &Sig{Keyword: "func", Params: params(d.Type.Params), Returns: params(d.Type.Results)}
			builtinDecls[d.Name.Name] = builtinDecl{Doc: d.Doc.Text(), Line: fs.Position(d.Name.Pos()).Line, Sig: text(&cp), Sig2: sig}
		case *ast.GenDecl:
			for _, sp := range d.Specs {
				doc := d.Doc
				switch sp := sp.(type) {
				case *ast.TypeSpec:
					if sp.Doc != nil {
						doc = sp.Doc
					}
					builtinDecls[sp.Name.Name] = builtinDecl{Doc: doc.Text(), Line: fs.Position(sp.Name.Pos()).Line, Sig: "type " + text(sp)}
				case *ast.ValueSpec:
					if sp.Doc != nil {
						doc = sp.Doc
					}
					kw := "const "
					if d.Tok == token.VAR {
						kw = "var "
					}
					for _, n := range sp.Names {
						builtinDecls[n.Name] = builtinDecl{Doc: doc.Text(), Line: fs.Position(n.Pos()).Line, Sig: kw + text(sp)}
					}
				}
			}
		}
	}
}
