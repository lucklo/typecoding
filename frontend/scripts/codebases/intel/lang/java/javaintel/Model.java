// SPDX-License-Identifier: AGPL-3.0-only
package javaintel;

import com.sun.source.doctree.AttributeTree;
import com.sun.source.doctree.DocCommentTree;
import com.sun.source.doctree.DocTree;
import com.sun.source.doctree.EndElementTree;
import com.sun.source.doctree.EntityTree;
import com.sun.source.doctree.LinkTree;
import com.sun.source.doctree.LiteralTree;
import com.sun.source.doctree.ParamTree;
import com.sun.source.doctree.ReferenceTree;
import com.sun.source.doctree.ReturnTree;
import com.sun.source.doctree.StartElementTree;
import com.sun.source.doctree.TextTree;
import com.sun.source.doctree.ValueTree;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import javax.lang.model.element.Element;
import javax.lang.model.element.ElementKind;
import javax.lang.model.element.ExecutableElement;
import javax.lang.model.element.Modifier;
import javax.lang.model.element.PackageElement;
import javax.lang.model.element.TypeElement;
import javax.lang.model.element.TypeParameterElement;
import javax.lang.model.element.VariableElement;
import javax.lang.model.type.ArrayType;
import javax.lang.model.type.DeclaredType;
import javax.lang.model.type.IntersectionType;
import javax.lang.model.type.TypeKind;
import javax.lang.model.type.TypeMirror;
import javax.lang.model.type.TypeVariable;
import javax.lang.model.type.UnionType;
import javax.lang.model.type.WildcardType;
import javax.lang.model.util.Elements;
import javax.lang.model.util.Types;

/**
 * The intel v2 record model + the deterministic renderers that fill it from
 * javax.lang.model: symbol ids, one-line signatures, structured signatures,
 * type refs (simple names + resolvable parts), type shapes, and Javadoc →
 * plain text (first sentence + body, per-@param docs, @return).
 */
final class Model {
  private Model() {}

  /* ------------------------------- records ------------------------------- */

  static final class TypeRef {
    String text;
    String symbol;
    final List<Part> parts = new ArrayList<>();
  }

  record Part(String text, String symbol, int start, int end) {}

  static final class Param {
    String name;
    TypeRef type;
    boolean variadic;
    String doc;
  }

  static final class Sig {
    String keyword;
    final List<String> modifiers = new ArrayList<>();
    Param receiver;
    final List<String> typeParams = new ArrayList<>();
    final List<Param> params = new ArrayList<>();
    final List<Param> returns = new ArrayList<>();
  }

  static final class Member {
    String name;
    String kind;
    TypeRef type;
    Sig sig;
    String sigText;
    String doc;
    String symbol;
    boolean exported;
    boolean isStatic;
  }

  static final class TypeInfo {
    String shape;
    final List<TypeRef> extendsRefs = new ArrayList<>();
    final List<TypeRef> implementsRefs = new ArrayList<>();
    final List<String> typeParams = new ArrayList<>();
    final List<Member> members = new ArrayList<>();
    int memberTotal;
  }

  static final class Def {
    String where; // corpus | stdlib | external
    String path = "";
    int line;
    String pkg;
    String module;
    String version;
    String url;
  }

  static final class Sym {
    String id;
    String kind;
    String name;
    String qualifiedName;
    String signature;
    List<String> doc;
    Def def = new Def();
    Sig sig;
    TypeInfo type;
    TypeRef declaredType;
    boolean exported;
    /** true once the record was rebuilt from a source-attributed element (docs, lines, param names) */
    boolean fromSource;
  }

  /* --------------------------------- ids --------------------------------- */

  static boolean isType(Element e) {
    return e instanceof TypeElement;
  }

  static TypeElement topLevel(Element e) {
    Element cur = e;
    TypeElement top = null;
    while (cur != null && !(cur instanceof PackageElement) && cur.getKind() != ElementKind.MODULE) {
      if (cur instanceof TypeElement te) top = te;
      cur = cur.getEnclosingElement();
    }
    return top;
  }

  static TypeElement declaringType(Element e) {
    Element cur = e.getEnclosingElement();
    while (cur != null && !(cur instanceof TypeElement)) cur = cur.getEnclosingElement();
    return (TypeElement) cur;
  }

  static PackageElement packageOf(Elements elements, Element e) {
    return elements.getPackageOf(e);
  }

  static String erasedName(Types types, TypeMirror t) {
    TypeMirror er = types.erasure(t);
    return er.toString();
  }

  /** Stable, OS-independent id (never a local: those are made by the scanner). */
  static String idOf(Elements elements, Types types, Element e) {
    switch (e.getKind()) {
      case PACKAGE:
        return "java:pkg:" + ((PackageElement) e).getQualifiedName();
      case MODULE:
        return "java:mod:" + e.getSimpleName();
      case CLASS, INTERFACE, ENUM, RECORD, ANNOTATION_TYPE:
        return "java:" + elements.getBinaryName((TypeElement) e);
      case METHOD, CONSTRUCTOR: {
        ExecutableElement ex = (ExecutableElement) e;
        TypeElement owner = declaringType(e);
        StringBuilder sb = new StringBuilder("java:").append(elements.getBinaryName(owner)).append('#');
        sb.append(e.getKind() == ElementKind.CONSTRUCTOR ? "<init>" : e.getSimpleName().toString()).append('(');
        boolean first = true;
        for (VariableElement p : ex.getParameters()) {
          if (!first) sb.append(',');
          first = false;
          sb.append(erasedName(types, p.asType()));
        }
        return sb.append(')').toString();
      }
      case FIELD, ENUM_CONSTANT, RECORD_COMPONENT: {
        TypeElement owner = declaringType(e);
        return "java:" + elements.getBinaryName(owner) + "#" + e.getSimpleName();
      }
      default:
        return null;
    }
  }

  /* ------------------------------- kinds --------------------------------- */

  static String kindOf(Element e) {
    return switch (e.getKind()) {
      case CLASS, RECORD -> "class";
      case INTERFACE, ANNOTATION_TYPE -> "interface";
      case ENUM -> "enum";
      case METHOD, CONSTRUCTOR -> "method";
      case FIELD -> {
        Set<Modifier> m = e.getModifiers();
        yield m.contains(Modifier.STATIC) && m.contains(Modifier.FINAL) ? "constant" : "field";
      }
      case ENUM_CONSTANT -> "constant";
      case RECORD_COMPONENT -> "field";
      case PARAMETER -> "parameter";
      case LOCAL_VARIABLE, RESOURCE_VARIABLE, EXCEPTION_PARAMETER, BINDING_VARIABLE -> "variable";
      case TYPE_PARAMETER -> "type";
      case PACKAGE -> "package";
      case MODULE -> "module";
      default -> "unknown";
    };
  }

  static String memberKindOf(Element e) {
    return switch (e.getKind()) {
      case CLASS, INTERFACE, ENUM, RECORD, ANNOTATION_TYPE -> "type";
      case METHOD -> "method";
      case CONSTRUCTOR -> "constructor";
      case ENUM_CONSTANT -> "variant";
      case FIELD -> {
        Set<Modifier> m = e.getModifiers();
        yield m.contains(Modifier.STATIC) && m.contains(Modifier.FINAL) ? "constant" : "field";
      }
      default -> "field";
    };
  }

  static String shapeOf(TypeElement te) {
    return switch (te.getKind()) {
      case INTERFACE, ANNOTATION_TYPE -> "interface";
      case ENUM -> "enum";
      case RECORD -> "record";
      default -> "class";
    };
  }

  static boolean exported(Element e) {
    Set<Modifier> m = e.getModifiers();
    if (m.contains(Modifier.PUBLIC) || m.contains(Modifier.PROTECTED)) return true;
    // interface members are implicitly public
    Element owner = e.getEnclosingElement();
    return owner != null && (owner.getKind() == ElementKind.INTERFACE || owner.getKind() == ElementKind.ANNOTATION_TYPE)
        && !m.contains(Modifier.PRIVATE) && e.getKind() != ElementKind.CLASS;
  }

  private static final Modifier[] MOD_ORDER = {
    Modifier.PUBLIC, Modifier.PROTECTED, Modifier.PRIVATE, Modifier.ABSTRACT, Modifier.DEFAULT, Modifier.STATIC,
    Modifier.SEALED, Modifier.NON_SEALED, Modifier.FINAL, Modifier.TRANSIENT, Modifier.VOLATILE,
    Modifier.SYNCHRONIZED, Modifier.NATIVE, Modifier.STRICTFP,
  };

  static List<String> modifiers(Element e) {
    List<String> out = new ArrayList<>();
    Set<Modifier> m = e.getModifiers();
    for (Modifier mod : MOD_ORDER) if (m.contains(mod)) out.add(mod.toString());
    return out;
  }

  /* ------------------------------ type refs ------------------------------ */

  /** Renders a TypeMirror with simple names; every DeclaredType becomes a part. */
  static final class TypeRenderer {
    private final Elements elements;
    private final Types types;
    private final java.util.function.BiConsumer<String, TypeElement> onType;
    private final StringBuilder sb = new StringBuilder();
    private final List<Part> parts = new ArrayList<>();
    private String head;
    private int depth;

    TypeRenderer(Elements elements, Types types, java.util.function.BiConsumer<String, TypeElement> onType) {
      this.elements = elements;
      this.types = types;
      this.onType = onType;
    }

    TypeRef render(TypeMirror t) {
      sb.setLength(0);
      parts.clear();
      head = null;
      depth = 0;
      walk(t, true);
      TypeRef r = new TypeRef();
      r.text = sb.toString();
      r.symbol = head;
      r.parts.addAll(parts);
      return r;
    }

    String text(TypeMirror t) {
      return render(t).text;
    }

    private void walk(TypeMirror t, boolean headCandidate) {
      if (t == null) {
        sb.append("?");
        return;
      }
      switch (t.getKind()) {
        case DECLARED -> {
          DeclaredType dt = (DeclaredType) t;
          TypeElement te = (TypeElement) dt.asElement();
          int start = sb.length();
          String simple = nestedName(te);
          sb.append(simple);
          String id = idOf(elements, types, te);
          if (id != null) {
            onType.accept(id, te);
            parts.add(new Part(simple, id, start, start + simple.length()));
            if (headCandidate && head == null) head = id;
          }
          List<? extends TypeMirror> args = dt.getTypeArguments();
          if (!args.isEmpty()) {
            sb.append('<');
            depth++;
            for (int i = 0; i < args.size(); i++) {
              if (i > 0) sb.append(", ");
              walk(args.get(i), false);
            }
            depth--;
            sb.append('>');
          }
        }
        case ARRAY -> {
          walk(((ArrayType) t).getComponentType(), headCandidate);
          sb.append("[]");
        }
        case WILDCARD -> {
          WildcardType w = (WildcardType) t;
          sb.append('?');
          if (w.getExtendsBound() != null) {
            sb.append(" extends ");
            walk(w.getExtendsBound(), false);
          } else if (w.getSuperBound() != null) {
            sb.append(" super ");
            walk(w.getSuperBound(), false);
          }
        }
        case TYPEVAR -> sb.append(((TypeVariable) t).asElement().getSimpleName());
        case INTERSECTION -> {
          List<? extends TypeMirror> bs = ((IntersectionType) t).getBounds();
          for (int i = 0; i < bs.size(); i++) {
            if (i > 0) sb.append(" & ");
            walk(bs.get(i), false);
          }
        }
        case UNION -> {
          List<? extends TypeMirror> alts = ((UnionType) t).getAlternatives();
          for (int i = 0; i < alts.size(); i++) {
            if (i > 0) sb.append(" | ");
            walk(alts.get(i), i == 0 && headCandidate);
          }
        }
        case ERROR -> sb.append(t.toString());
        case EXECUTABLE, PACKAGE, MODULE, NONE, OTHER -> sb.append(t.getKind() == TypeKind.NONE ? "void" : t.toString());
        default -> sb.append(t.toString()); // primitives, void, null
      }
    }

    /** Outer.Inner for nested types, simple name otherwise (no package). */
    static String nestedName(TypeElement te) {
      Element enc = te.getEnclosingElement();
      if (enc instanceof TypeElement outer) return nestedName(outer) + "." + te.getSimpleName();
      return te.getSimpleName().toString();
    }
  }

  /* ------------------------------ signatures ----------------------------- */

  static String typeParamText(TypeRenderer tr, TypeParameterElement tp) {
    StringBuilder sb = new StringBuilder(tp.getSimpleName());
    List<String> bounds = new ArrayList<>();
    for (TypeMirror b : tp.getBounds()) {
      String s = tr.text(b);
      if (!s.equals("Object")) bounds.add(s);
    }
    if (!bounds.isEmpty()) sb.append(" extends ").append(String.join(" & ", bounds));
    return sb.toString();
  }

  static boolean isClassfileParamName(String n) {
    return n.matches("arg\\d+");
  }

  /** Structured signature of a method/constructor. */
  static Sig sigOf(Elements elements, Types types, TypeRenderer tr, ExecutableElement ex, boolean hasSource,
      Map<String, String> paramDocs, String returnDoc) {
    Sig s = new Sig();
    boolean ctor = ex.getKind() == ElementKind.CONSTRUCTOR;
    if (ctor) s.keyword = "new";
    s.modifiers.addAll(modifiers(ex));
    for (TypeParameterElement tp : ex.getTypeParameters()) s.typeParams.add(typeParamText(tr, tp));
    TypeElement owner = declaringType(ex);
    if (!ctor && !ex.getModifiers().contains(Modifier.STATIC) && owner != null) {
      Param r = new Param();
      r.type = tr.render(owner.asType());
      // simple-name text (drop type args of the raw self type for brevity)
      s.receiver = r;
    }
    List<? extends VariableElement> ps = ex.getParameters();
    for (int i = 0; i < ps.size(); i++) {
      VariableElement p = ps.get(i);
      Param out = new Param();
      String n = p.getSimpleName().toString();
      if (hasSource || !isClassfileParamName(n)) out.name = n;
      TypeMirror pt = p.asType();
      if (ex.isVarArgs() && i == ps.size() - 1 && pt.getKind() == TypeKind.ARRAY) {
        out.variadic = true;
        TypeRef r = tr.render(((ArrayType) pt).getComponentType());
        r.text = r.text + "...";
        out.type = r;
      } else {
        out.type = tr.render(pt);
      }
      if (paramDocs != null && out.name != null && paramDocs.containsKey(out.name)) out.doc = paramDocs.get(out.name);
      s.params.add(out);
    }
    TypeMirror ret = ctor && owner != null ? owner.asType() : ex.getReturnType();
    if (ret != null && ret.getKind() != TypeKind.VOID) {
      Param r = new Param();
      r.type = tr.render(ret);
      if (returnDoc != null && !returnDoc.isEmpty()) r.doc = returnDoc;
      s.returns.add(r);
    }
    return s;
  }

  /** One-line, IDE-hover-like signature. */
  static String signatureText(TypeRenderer tr, Element e, boolean hasSource) {
    StringBuilder sb = new StringBuilder();
    switch (e.getKind()) {
      case PACKAGE -> sb.append("package ").append(((PackageElement) e).getQualifiedName());
      case MODULE -> sb.append("module ").append(e.getSimpleName());
      case CLASS, INTERFACE, ENUM, RECORD, ANNOTATION_TYPE -> {
        TypeElement te = (TypeElement) e;
        List<String> mods = modifiers(te);
        if (!mods.isEmpty()) sb.append(String.join(" ", mods)).append(' ');
        sb.append(switch (te.getKind()) {
          case INTERFACE -> "interface ";
          case ENUM -> "enum ";
          case RECORD -> "record ";
          case ANNOTATION_TYPE -> "@interface ";
          default -> "class ";
        });
        sb.append(TypeRenderer.nestedName(te));
        appendTypeParams(tr, sb, te.getTypeParameters());
        if (te.getKind() == ElementKind.RECORD) {
          sb.append('(');
          boolean first = true;
          for (Element m : te.getEnclosedElements()) {
            if (m.getKind() != ElementKind.RECORD_COMPONENT) continue;
            if (!first) sb.append(", ");
            first = false;
            sb.append(tr.text(m.asType())).append(' ').append(m.getSimpleName());
          }
          sb.append(')');
        }
        TypeMirror sup = te.getSuperclass();
        if (sup != null && sup.getKind() == TypeKind.DECLARED && te.getKind() == ElementKind.CLASS) {
          String s = tr.text(sup);
          if (!s.equals("Object")) sb.append(" extends ").append(s);
        }
        List<? extends TypeMirror> ifs = te.getInterfaces();
        if (!ifs.isEmpty() && te.getKind() != ElementKind.ANNOTATION_TYPE) {
          sb.append(te.getKind() == ElementKind.INTERFACE ? " extends " : " implements ");
          for (int i = 0; i < ifs.size(); i++) {
            if (i > 0) sb.append(", ");
            sb.append(tr.text(ifs.get(i)));
          }
        }
      }
      case METHOD, CONSTRUCTOR -> {
        ExecutableElement ex = (ExecutableElement) e;
        List<String> mods = modifiers(ex);
        if (!mods.isEmpty()) sb.append(String.join(" ", mods)).append(' ');
        if (!ex.getTypeParameters().isEmpty()) {
          appendTypeParams(tr, sb, ex.getTypeParameters());
          sb.append(' ');
        }
        TypeElement owner = declaringType(ex);
        if (ex.getKind() == ElementKind.CONSTRUCTOR) {
          sb.append(owner == null ? "<init>" : owner.getSimpleName().toString());
        } else {
          sb.append(tr.text(ex.getReturnType())).append(' ').append(ex.getSimpleName());
        }
        sb.append('(');
        List<? extends VariableElement> ps = ex.getParameters();
        for (int i = 0; i < ps.size(); i++) {
          if (i > 0) sb.append(", ");
          VariableElement p = ps.get(i);
          TypeMirror pt = p.asType();
          if (ex.isVarArgs() && i == ps.size() - 1 && pt.getKind() == TypeKind.ARRAY) {
            sb.append(tr.text(((ArrayType) pt).getComponentType())).append("...");
          } else {
            sb.append(tr.text(pt));
          }
          String n = p.getSimpleName().toString();
          if (hasSource || !isClassfileParamName(n)) sb.append(' ').append(n);
        }
        sb.append(')');
        List<? extends TypeMirror> thrown = ex.getThrownTypes();
        if (!thrown.isEmpty()) {
          sb.append(" throws ");
          for (int i = 0; i < thrown.size(); i++) {
            if (i > 0) sb.append(", ");
            sb.append(tr.text(thrown.get(i)));
          }
        }
      }
      case FIELD, ENUM_CONSTANT, RECORD_COMPONENT, PARAMETER, LOCAL_VARIABLE, RESOURCE_VARIABLE,
          EXCEPTION_PARAMETER, BINDING_VARIABLE -> {
        List<String> mods = modifiers(e);
        if (!mods.isEmpty()) sb.append(String.join(" ", mods)).append(' ');
        if (e.getKind() == ElementKind.ENUM_CONSTANT) {
          TypeElement owner = declaringType(e);
          sb.append(owner == null ? "" : owner.getSimpleName() + ".").append(e.getSimpleName());
        } else {
          sb.append(tr.text(e.asType())).append(' ').append(e.getSimpleName());
        }
      }
      case TYPE_PARAMETER -> sb.append("<").append(typeParamText(tr, (TypeParameterElement) e)).append(">");
      default -> sb.append(e.getSimpleName());
    }
    return sb.toString().replaceAll("\\s+", " ").trim();
  }

  private static void appendTypeParams(TypeRenderer tr, StringBuilder sb, List<? extends TypeParameterElement> tps) {
    if (tps.isEmpty()) return;
    sb.append('<');
    for (int i = 0; i < tps.size(); i++) {
      if (i > 0) sb.append(", ");
      sb.append(typeParamText(tr, tps.get(i)));
    }
    sb.append('>');
  }

  static String qualifiedName(Element e) {
    return switch (e.getKind()) {
      case PACKAGE -> ((PackageElement) e).getQualifiedName().toString();
      case MODULE -> e.getSimpleName().toString();
      case CLASS, INTERFACE, ENUM, RECORD, ANNOTATION_TYPE -> ((TypeElement) e).getQualifiedName().toString();
      case METHOD, FIELD, ENUM_CONSTANT, RECORD_COMPONENT -> {
        TypeElement owner = declaringType(e);
        yield (owner == null ? "" : TypeRenderer.nestedName(owner) + ".") + e.getSimpleName();
      }
      case CONSTRUCTOR -> {
        TypeElement owner = declaringType(e);
        yield owner == null ? "<init>" : TypeRenderer.nestedName(owner) + "." + owner.getSimpleName();
      }
      default -> e.getSimpleName().toString();
    };
  }

  static String displayName(Element e) {
    if (e.getKind() == ElementKind.CONSTRUCTOR) {
      TypeElement owner = declaringType(e);
      return owner == null ? "<init>" : owner.getSimpleName().toString();
    }
    if (e.getKind() == ElementKind.PACKAGE) {
      String q = ((PackageElement) e).getQualifiedName().toString();
      int dot = q.lastIndexOf('.');
      return dot < 0 ? q : q.substring(dot + 1);
    }
    return e.getSimpleName().toString();
  }

  /* --------------------------------- docs -------------------------------- */

  static final class Doc {
    final List<String> lines = new ArrayList<>();
    final Map<String, String> params = new LinkedHashMap<>();
    String returns;
    String firstLine() {
      return lines.isEmpty() ? null : lines.get(0);
    }
  }

  private static final Map<String, String> ENTITIES = new TreeMap<>(Map.of(
      "lt", "<", "gt", ">", "amp", "&", "quot", "\"", "apos", "'", "nbsp", " ", "#39", "'", "#64", "@", "ndash", "–", "mdash", "—"));

  static Doc docOf(DocCommentTree dc) {
    if (dc == null) return null;
    Doc d = new Doc();
    StringBuilder body = new StringBuilder();
    render(dc.getFirstSentence(), body);
    String first = body.toString();
    body.setLength(0);
    render(dc.getBody(), body);
    String rest = body.toString();
    String firstSentence = oneLine(first);
    if (!firstSentence.isEmpty()) d.lines.add(firstSentence);
    String all = rest.isBlank() ? "" : "\n" + rest.trim();
    for (String raw : all.split("\n")) {
      String l = raw.replaceAll("[ \\t]+", " ").trim();
      if (l.isEmpty()) {
        if (!d.lines.isEmpty() && !d.lines.get(d.lines.size() - 1).isEmpty()) d.lines.add("");
        continue;
      }
      d.lines.add(l);
    }
    while (!d.lines.isEmpty() && d.lines.get(d.lines.size() - 1).isEmpty()) d.lines.remove(d.lines.size() - 1);
    for (DocTree b : dc.getBlockTags()) {
      if (b instanceof ParamTree p && !p.isTypeParameter()) {
        StringBuilder sb = new StringBuilder();
        render(p.getDescription(), sb);
        d.params.put(p.getName().toString(), oneLine(sb.toString()));
      } else if (b instanceof ReturnTree r) {
        StringBuilder sb = new StringBuilder();
        render(r.getDescription(), sb);
        d.returns = oneLine(sb.toString());
      }
    }
    return d;
  }

  static String oneLine(String s) {
    return s.replaceAll("\\s+", " ").trim();
  }

  private static void render(List<? extends DocTree> trees, StringBuilder sb) {
    for (DocTree t : trees) render(t, sb);
  }

  private static void render(DocTree t, StringBuilder sb) {
    switch (t.getKind()) {
      case TEXT -> sb.append(((TextTree) t).getBody());
      case CODE, LITERAL -> sb.append(((LiteralTree) t).getBody().getBody());
      case LINK, LINK_PLAIN -> {
        LinkTree l = (LinkTree) t;
        if (!l.getLabel().isEmpty()) render(l.getLabel(), sb);
        else sb.append(refText(l.getReference()));
      }
      case REFERENCE -> sb.append(refText((ReferenceTree) t));
      case ENTITY -> {
        String n = ((EntityTree) t).getName().toString();
        String v = ENTITIES.get(n);
        if (v != null) sb.append(v);
        else if (n.startsWith("#x")) sb.appendCodePoint(Integer.parseInt(n.substring(2), 16));
        else if (n.startsWith("#")) sb.appendCodePoint(Integer.parseInt(n.substring(1)));
        else sb.append('&').append(n).append(';');
      }
      case START_ELEMENT -> {
        String n = ((StartElementTree) t).getName().toString().toLowerCase();
        switch (n) {
          case "p", "br", "pre", "ul", "ol", "table", "tr", "div", "h1", "h2", "h3", "h4", "dl", "blockquote" -> sb.append('\n');
          case "li", "dt" -> sb.append("\n- ");
          case "dd" -> sb.append("\n  ");
          default -> {}
        }
      }
      case END_ELEMENT -> {
        String n = ((EndElementTree) t).getName().toString().toLowerCase();
        switch (n) {
          case "p", "pre", "ul", "ol", "table", "div", "h1", "h2", "h3", "h4", "dl", "blockquote" -> sb.append('\n');
          default -> {}
        }
      }
      case ATTRIBUTE -> {}
      case VALUE -> {
        ValueTree v = (ValueTree) t;
        if (v.getReference() != null) sb.append(refText(v.getReference()));
      }
      case INHERIT_DOC, DOC_ROOT, INDEX, SYSTEM_PROPERTY, SUMMARY, SNIPPET, SPEC, ERRONEOUS, UNKNOWN_INLINE_TAG -> {
        // keep the visible payload of the common inline tags (@summary, @index term)
        if (t instanceof com.sun.source.doctree.SummaryTree s) render(s.getSummary(), sb);
        else if (t instanceof com.sun.source.doctree.IndexTree i) render(List.of(i.getSearchTerm()), sb);
        else if (t instanceof com.sun.source.doctree.ErroneousTree er) sb.append(er.getBody());
      }
      default -> {}
    }
  }

  private static String refText(ReferenceTree r) {
    String s = r.getSignature();
    // java.util.Map#get(Object) → Map.get(Object); #foo → foo
    int hash = s.indexOf('#');
    String type = hash < 0 ? s : s.substring(0, hash);
    String member = hash < 0 ? "" : s.substring(hash + 1);
    int dot = type.lastIndexOf('.');
    if (dot >= 0 && dot + 1 < type.length() && Character.isUpperCase(type.charAt(dot + 1))) type = type.substring(dot + 1);
    else if (dot >= 0 && !type.isEmpty() && member.isEmpty()) type = type.substring(dot + 1);
    if (member.isEmpty()) return type;
    return type.isEmpty() ? member : type + "." + member;
  }

  @SuppressWarnings("unused")
  private static String attr(AttributeTree a) {
    return a.getName().toString();
  }
}
