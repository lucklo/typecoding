// SPDX-License-Identifier: AGPL-3.0-only
package javaintel;

import com.sun.source.tree.AnnotationTree;
import com.sun.source.tree.ClassTree;
import com.sun.source.tree.CompilationUnitTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.IdentifierTree;
import com.sun.source.tree.ImportTree;
import com.sun.source.tree.LineMap;
import com.sun.source.tree.MemberReferenceTree;
import com.sun.source.tree.MemberSelectTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.NewClassTree;
import com.sun.source.tree.PackageTree;
import com.sun.source.tree.ParameterizedTypeTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.TypeParameterTree;
import com.sun.source.tree.VariableTree;
import com.sun.source.util.DocTrees;
import com.sun.source.util.JavacTask;
import com.sun.source.util.SourcePositions;
import com.sun.source.util.TreePath;
import com.sun.source.util.TreePathScanner;
import com.sun.source.util.Trees;
import com.sun.tools.javac.tree.JCTree;
import java.io.IOException;
import java.io.PrintStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileSystem;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import javax.lang.model.element.Element;
import javax.lang.model.element.ElementKind;
import javax.lang.model.element.ExecutableElement;
import javax.lang.model.element.Modifier;
import javax.lang.model.element.ModuleElement;
import javax.lang.model.element.PackageElement;
import javax.lang.model.element.TypeElement;
import javax.lang.model.element.TypeParameterElement;
import javax.lang.model.element.VariableElement;
import javax.lang.model.type.DeclaredType;
import javax.lang.model.type.ExecutableType;
import javax.lang.model.type.TypeKind;
import javax.lang.model.type.TypeMirror;
import javax.lang.model.util.Elements;
import javax.lang.model.util.Types;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticListener;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.StandardLocation;
import javax.tools.ToolProvider;

/**
 * javaintel — the Java source-set extractor (plan v3): ONE javac front end
 * (JavacTask: com.sun.source + javax.lang.model + DocTrees) attributes a Maven
 * module of the clone with its build-tool-printed classpath and emits intel v2
 * records: occurrences (Trees.getElement at every identifier), kinds,
 * structured signatures with per-@param docs, type shapes + members (declared +
 * inherited), declared types, origin (corpus / stdlib · jdk / external ·
 * g:a@v) and docs.oracle.com / javadoc.io urls. Stdlib and external symbols
 * are first seen as class files; the declaring files of every referenced one
 * are then attributed from the JDK's src.zip (--patch-module) / the
 * dependency's -sources.jar so that docs, parameter names and lines are exact.
 *
 *   java --add-exports jdk.compiler/com.sun.tools.javac.tree=ALL-UNNAMED -cp classes javaintel.Main
 *        --root <clone> --deps <deps.json> --module <dir> --m2 <repo> --jdk-src <dir>
 *        --files <served list> --out <json>
 *
 * Determinism: every map keyed by symbol id is emitted sorted; positions are
 * char (UTF-16) offsets; no absolute path, timestamp or host name reaches the
 * output (paths are repo-relative, "<module>/<pkg>/<Type>.java" or
 * "<g>:<a>@<v>/<pkg>/<Type>.java").
 */
public final class Main {
  static final String VERSION = "0.1.0";
  static final int MEMBER_EMIT_CAP = 60;

  /* ------------------------------- CLI ----------------------------------- */

  Path root;
  Path depsJson;
  String moduleDir;
  Path m2;
  Path jdkSrc;
  Path filesList;
  Path out;
  boolean verbose;

  /* ------------------------------ state ---------------------------------- */

  final Map<String, Model.Sym> symbols = new HashMap<>();
  /** id → the element that produced it (per task; reset per pass) */
  final Map<String, Element> elementOf = new HashMap<>();
  final Set<String> level0 = new LinkedHashSet<>();
  final Set<String> level1 = new LinkedHashSet<>();
  final Map<String, FileOut> files = new TreeMap<>();
  final Map<String, Long> stats = new TreeMap<>();
  final List<String> firstErrors = new ArrayList<>();
  final List<String> mismatches = new ArrayList<>();
  final List<String> unknownOrigins = new ArrayList<>();
  /** package name → its single verifiable declaring location, or null. Valid for the
   *  whole run: source roots, classpath and jdkSrc are the module's, not the task's. */
  final Map<String, Model.Def> pkgOrigins = new HashMap<>();
  String jdkVersion;
  List<DepJar> classpath = new ArrayList<>();
  Map<String, DepJar> jarByPath = new HashMap<>();
  List<String> sourceRoots = new ArrayList<>();
  /** every module of the clone: dir → source roots (all) and reactor deps (module dirs) */
  final Map<String, List<String>> moduleRoots = new LinkedHashMap<>();
  final Map<String, List<String>> moduleReactor = new LinkedHashMap<>();
  /** main source roots of the reactor closure of this module (attributed as explicit units, never scanned) */
  final List<String> siblingRoots = new ArrayList<>();

  // per-task
  JavacTask task;
  Trees trees;
  DocTrees docTrees;
  Elements elements;
  Types types;
  StandardJavaFileManager fm;
  Model.TypeRenderer tr;
  Set<String> servedFiles = new HashSet<>();

  static final class FileOut {
    final String path;
    final Set<String> symbolIds = new TreeSet<>();
    final List<long[]> occurrences = new ArrayList<>(); // line, col, len
    final List<String> occSym = new ArrayList<>();
    final List<String> occRole = new ArrayList<>();
    final List<Object[]> enclosing = new ArrayList<>(); // line, endLine, id
    final Map<String, Model.Sym> locals = new TreeMap<>();
    FileOut(String path) { this.path = path; }
  }

  record DepJar(String rel, String group, String artifact, String version, String sources) {}

  public static void main(String[] args) throws Exception {
    Main m = new Main();
    for (int i = 0; i < args.length; i++) {
      switch (args[i]) {
        case "--version" -> { System.out.println("javaintel " + VERSION); return; }
        case "--root" -> m.root = Path.of(args[++i]).toAbsolutePath().normalize();
        case "--deps" -> m.depsJson = Path.of(args[++i]);
        case "--module" -> m.moduleDir = args[++i];
        case "--m2" -> m.m2 = Path.of(args[++i]).toAbsolutePath().normalize();
        case "--jdk-src" -> m.jdkSrc = Path.of(args[++i]).toAbsolutePath().normalize();
        case "--files" -> m.filesList = Path.of(args[++i]);
        case "--out" -> m.out = Path.of(args[++i]);
        case "--verbose" -> m.verbose = true;
        default -> throw new IllegalArgumentException("unknown arg " + args[i]);
      }
    }
    if (m.root == null || m.depsJson == null || m.moduleDir == null || m.m2 == null || m.jdkSrc == null || m.filesList == null || m.out == null) {
      System.err.println("usage: javaintel.Main --root <clone> --deps <deps.json> --module <dir> --m2 <repo> --jdk-src <dir> --files <list> --out <json>");
      System.exit(2);
    }
    long t0 = System.nanoTime();
    m.run();
    m.log(String.format(Locale.ROOT, "done in %.1fs", (System.nanoTime() - t0) / 1e9));
  }

  void log(String s) {
    System.err.println("[javaintel] " + s);
  }

  void bump(String k) { stats.merge(k, 1L, Long::sum); }
  void bump(String k, long n) { stats.merge(k, n, Long::sum); }

  /* ------------------------------ deps.json ------------------------------ */

  void readDeps() throws IOException {
    String json = Files.readString(depsJson, StandardCharsets.UTF_8);
    // tiny purpose-built reader: modules[] with dir, sourceRoots[], classpath[{jar,group,artifact,version,sources}]
    Matcher mm = Pattern.compile("\\{\"dir\":\"([^\"]*)\",\"sourceRoots\":\\[([^\\]]*)\\],\"classpathFile\":(true|false),\"classpath\":\\[(.*?)\\],\"reactor\":\\[([^\\]]*)\\]\\}", Pattern.DOTALL).matcher(json);
    boolean found = false;
    while (mm.find()) {
      String dir = mm.group(1);
      List<String> roots = new ArrayList<>();
      for (Matcher r = Pattern.compile("\"([^\"]*)\"").matcher(mm.group(2)); r.find(); ) roots.add(r.group(1));
      List<String> reactor = new ArrayList<>();
      for (Matcher r = Pattern.compile("\"([^\"]*)\"").matcher(mm.group(5)); r.find(); ) {
        String rr = r.group(1);
        if (rr.endsWith("/target/classes")) reactor.add(rr.substring(0, rr.length() - "/target/classes".length()));
      }
      moduleRoots.put(dir, roots);
      moduleReactor.put(dir, reactor);
      if (dir.equals(moduleDir)) {
        found = true;
        sourceRoots.addAll(roots);
        Matcher jm = Pattern.compile("\\{([^}]*)\\}").matcher(mm.group(4));
        while (jm.find()) {
          Map<String, String> f = new HashMap<>();
          for (Matcher kv = Pattern.compile("\"(\\w+)\":\"([^\"]*)\"").matcher(jm.group(1)); kv.find(); ) f.put(kv.group(1), kv.group(2));
          DepJar dj = new DepJar(f.get("jar"), f.get("group"), f.get("artifact"), f.get("version"), f.get("sources"));
          classpath.add(dj);
          jarByPath.put(m2.resolve(dj.rel()).toString(), dj);
        }
      }
    }
    if (!found) throw new IllegalStateException("module " + moduleDir + " not in " + depsJson);
    // reactor closure (depth-first, deterministic): their main roots become explicit units
    Set<String> seen = new LinkedHashSet<>();
    java.util.ArrayDeque<String> todo = new java.util.ArrayDeque<>(moduleReactor.getOrDefault(moduleDir, List.of()));
    while (!todo.isEmpty()) {
      String dep = todo.poll();
      if (dep.equals(moduleDir) || !seen.add(dep)) continue;
      for (String r : moduleRoots.getOrDefault(dep, List.of())) if (r.contains("/main/") || (r.contains("generated-sources") && !r.contains("generated-test-sources"))) siblingRoots.add(r);
      todo.addAll(moduleReactor.getOrDefault(dep, List.of()));
    }
  }

  /* --------------------------------- run --------------------------------- */

  void run() throws Exception {
    readDeps();
    String rv = Runtime.version().toString();
    int dash = rv.indexOf('-');
    jdkVersion = dash > 0 ? rv.substring(0, dash) : rv;
    for (String l : Files.readAllLines(filesList, StandardCharsets.UTF_8)) {
      String p = l.trim();
      if (!p.isEmpty()) servedFiles.add(p);
    }
    // 1. main pass: every .java of the module's source roots (module-info excluded: we compile in the unnamed module)
    List<Path> units = new ArrayList<>();
    Set<String> unitKeys = new HashSet<>();
    List<String> allRoots = new ArrayList<>(sourceRoots);
    allRoots.addAll(siblingRoots);
    for (String r : allRoots) {
      Path dir = root.resolve(r);
      if (!Files.isDirectory(dir)) continue;
      try (Stream<Path> s = Files.walk(dir)) {
        for (Path p : s.filter(p -> p.toString().endsWith(".java") && !p.getFileName().toString().equals("module-info.java")).sorted().toList()) {
          String key = dir.relativize(p).toString().replace('\\', '/');
          if (unitKeys.add(key)) units.add(p);
          else bump("duplicateUnitsSkipped");
        }
      }
    }
    if (units.isEmpty()) throw new IllegalStateException("no .java under " + sourceRoots);
    List<String> cp = new ArrayList<>();
    for (DepJar d : classpath) {
      Path p = m2.resolve(d.rel());
      if (Files.exists(p)) cp.add(p.toString());
      else bump("missingJars");
    }
    List<String> opts = new ArrayList<>(List.of("-proc:none", "-implicit:none", "-Xlint:none", "-nowarn", "-encoding", "UTF-8", "-Xmaxerrs", "100000", "-Xmaxwarns", "0"));
    if (!cp.isEmpty()) opts.addAll(List.of("-cp", String.join(java.io.File.pathSeparator, cp)));
    if (!siblingRoots.isEmpty()) bump("reactorSiblingRoots", siblingRoots.size());
    long t0 = System.nanoTime();
    List<CompilationUnitTree> cus = analyze(opts, units, "main");
    log(String.format(Locale.ROOT, "main pass: %d unit(s), %d jar(s), %d error diagnostic(s) in %.1fs", cus.size(), cp.size(), stats.getOrDefault("errors", 0L), (System.nanoTime() - t0) / 1e9));
    for (CompilationUnitTree cu : cus) {
      String rel = relPath(cu);
      if (rel == null || !servedFiles.contains(rel)) continue;
      new Scanner(cu, rel).scan(cu, null);
    }
    log("scanned " + files.size() + " served file(s): " + stats.getOrDefault("occurrences", 0L) + " occurrence(s), " + level0.size() + " level-0 symbol(s), " + stats.getOrDefault("unresolved", 0L) + " unresolved");
    // 2. level-0 records (full) → level-1 = ids their structure names (full, one step)
    for (String id : new ArrayList<>(level0)) ensure(id, true);
    Set<String> l1 = new LinkedHashSet<>();
    for (String id : level0) {
      Model.Sym s = symbols.get(id);
      if (s != null) collectNamed(s, l1);
    }
    for (FileOut fo : files.values()) for (Model.Sym s : fo.locals.values()) collectNamed(s, l1);
    l1.removeAll(level0);
    for (String id : l1) {
      if (elementOf.containsKey(id)) {
        level1.add(id);
        ensure(id, true);
      }
    }
    log("level-1: " + level1.size() + " symbol(s) named by level-0 structure");
    Set<String> l2 = new LinkedHashSet<>();
    for (String id : level1) {
      Model.Sym s = symbols.get(id);
      if (s != null) collectNamedTypes(s, l2);
    }
    l2.removeAll(level0);
    l2.removeAll(level1);
    int shallow = 0;
    for (String id : l2) {
      Element e = elementOf.get(id);
      if (e instanceof TypeElement && !symbols.containsKey(id)) {
        ensure(id, false);
        shallow++;
      }
    }
    log("level-2: " + shallow + " shallow type record(s) named by level-1 structure");
    // 3. source passes for non-corpus declaring files
    sourcePasses(cp);
    // 4. write
    write();
  }

  /** type ids named by a record's structure (heads/parts of every type ref; no member symbols). */
  static void collectNamedTypes(Model.Sym s, Set<String> out) {
    java.util.function.Consumer<Model.TypeRef> ref = r -> {
      if (r == null) return;
      if (r.symbol != null) out.add(r.symbol);
      for (Model.Part p : r.parts) out.add(p.symbol());
    };
    java.util.function.Consumer<Model.Sig> sig = g -> {
      if (g == null) return;
      if (g.receiver != null) ref.accept(g.receiver.type);
      for (Model.Param p : g.params) ref.accept(p.type);
      for (Model.Param p : g.returns) ref.accept(p.type);
    };
    ref.accept(s.declaredType);
    sig.accept(s.sig);
    if (s.type != null) {
      for (Model.TypeRef r : s.type.extendsRefs) ref.accept(r);
      for (Model.TypeRef r : s.type.implementsRefs) ref.accept(r);
      for (Model.Member m : s.type.members) {
        ref.accept(m.type);
        sig.accept(m.sig);
      }
    }
  }

  /** ids named by a record's structure (type heads/parts, members, supertypes). */
  static void collectNamed(Model.Sym s, Set<String> out) {
    java.util.function.Consumer<Model.TypeRef> ref = r -> {
      if (r == null) return;
      if (r.symbol != null) out.add(r.symbol);
      for (Model.Part p : r.parts) out.add(p.symbol());
    };
    java.util.function.Consumer<Model.Sig> sig = g -> {
      if (g == null) return;
      if (g.receiver != null) ref.accept(g.receiver.type);
      for (Model.Param p : g.params) ref.accept(p.type);
      for (Model.Param p : g.returns) ref.accept(p.type);
    };
    ref.accept(s.declaredType);
    sig.accept(s.sig);
    if (s.type != null) {
      for (Model.TypeRef r : s.type.extendsRefs) ref.accept(r);
      for (Model.TypeRef r : s.type.implementsRefs) ref.accept(r);
      for (Model.Member m : s.type.members) {
        ref.accept(m.type);
        sig.accept(m.sig);
        if (m.symbol != null) out.add(m.symbol);
      }
    }
  }

  /* -------------------------------- javac -------------------------------- */

  List<CompilationUnitTree> analyze(List<String> opts, List<Path> units, String label) throws IOException {
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    DiagnosticListener<JavaFileObject> diag = d -> {
      if (d.getKind() == Diagnostic.Kind.ERROR) {
        bump("errors");
        if (firstErrors.size() < 8) firstErrors.add(label + ": " + (d.getSource() == null ? "" : d.getSource().getName() + ":" + d.getLineNumber() + ": ") + d.getMessage(Locale.ROOT).split("\n")[0]);
      }
    };
    fm = compiler.getStandardFileManager(diag, Locale.ROOT, StandardCharsets.UTF_8);
    Iterable<? extends JavaFileObject> jfos = fm.getJavaFileObjectsFromPaths(units);
    task = (JavacTask) compiler.getTask(new java.io.PrintWriter(PrintStream.nullOutputStream()), fm, diag, opts, null, jfos);
    trees = Trees.instance(task);
    docTrees = DocTrees.instance(task);
    elements = task.getElements();
    types = task.getTypes();
    tr = new Model.TypeRenderer(elements, types, this::noteType);
    elementOf.clear();
    List<CompilationUnitTree> cus = new ArrayList<>();
    for (CompilationUnitTree cu : task.parse()) cus.add(cu);
    task.analyze();
    return cus;
  }

  String relPath(CompilationUnitTree cu) {
    URI u = cu.getSourceFile().toUri();
    if (!"file".equals(u.getScheme())) return null;
    Path p = Path.of(u).toAbsolutePath().normalize();
    if (!p.startsWith(root)) return null;
    return root.relativize(p).toString().replace('\\', '/');
  }

  /* ------------------------------- scanner ------------------------------- */

  static final Pattern CLASS_NAME = Pattern.compile("^(?:@\\s*interface|class|interface|enum|record)\\s+(?:/\\*.*?\\*/\\s*|//[^\\n]*\\n\\s*)*([A-Za-z_$][\\w$]*)", Pattern.DOTALL);

  final class Scanner extends TreePathScanner<Void, Void> {
    final CompilationUnitTree cu;
    final String rel;
    final String src;
    final LineMap lm;
    final SourcePositions sp;
    final FileOut fo;
    final IdentityHashMap<Element, String> localIds = new IdentityHashMap<>();
    boolean importMode;
    String forcedRole;

    Scanner(CompilationUnitTree cu, String rel) throws IOException {
      this.cu = cu;
      this.rel = rel;
      this.src = cu.getSourceFile().getCharContent(true).toString();
      this.lm = cu.getLineMap();
      this.sp = trees.getSourcePositions();
      this.fo = files.computeIfAbsent(rel, FileOut::new);
    }

    int line0(long pos) { return (int) lm.getLineNumber(pos) - 1; }
    int col(long pos) { return (int) (pos - lm.getStartPosition(lm.getLineNumber(pos))); }

    @Override
    public Void visitPackage(PackageTree t, Void v) {
      scan(t.getAnnotations(), null);
      scanExpr(t.getPackageName(), "def");
      return null;
    }

    @Override
    public Void visitImport(ImportTree t, Void v) {
      importMode = true;
      try {
        scan(t.getQualifiedIdentifier(), null);
      } finally {
        importMode = false;
      }
      return null;
    }

    /** scan a name expression forcing a role for every segment */
    void scanExpr(ExpressionTree e, String role) {
      String prev = forcedRole;
      forcedRole = role;
      try {
        scan(e, null);
      } finally {
        forcedRole = prev;
      }
    }

    @Override
    public Void visitIdentifier(IdentifierTree t, Void v) {
      emit(t, t.getName().toString(), sp.getStartPosition(cu, t));
      return null;
    }

    @Override
    public Void visitMemberSelect(MemberSelectTree t, Void v) {
      String name = t.getIdentifier().toString();
      long end = sp.getEndPosition(cu, t);
      if (end >= 0) emit(t, name, end - name.length());
      scan(t.getExpression(), null);
      return null;
    }

    @Override
    public Void visitMemberReference(MemberReferenceTree t, Void v) {
      String name = t.getName() == null ? "new" : t.getName().toString();
      long end = sp.getEndPosition(cu, t);
      if (end >= 0 && !name.equals("new") && !name.equals("<init>")) emit(t, name, end - name.length());
      scan(t.getQualifierExpression(), null);
      scan(t.getTypeArguments(), null);
      return null;
    }

    @Override
    public Void visitMethodInvocation(MethodInvocationTree t, Void v) {
      scan(t.getTypeArguments(), null);
      scan(t.getMethodSelect(), null);
      scan(t.getArguments(), null);
      return null;
    }

    @Override
    public Void visitNewClass(NewClassTree t, Void v) {
      scan(t.getEnclosingExpression(), null);
      scan(t.getTypeArguments(), null);
      Tree id = t.getIdentifier();
      List<? extends Tree> typeArgs = List.of();
      if (id instanceof ParameterizedTypeTree ptt) {
        typeArgs = ptt.getTypeArguments();
        id = ptt.getType();
      }
      // the class-name token of `new X(...)` names the CONSTRUCTOR (a call)
      Element ctor = trees.getElement(getCurrentPath());
      boolean anonCtor = ctor != null && ctor.getEnclosingElement() instanceof TypeElement ct && ct.getNestingKind() == javax.lang.model.element.NestingKind.ANONYMOUS;
      if (ctor != null && ctor.getKind() == ElementKind.CONSTRUCTOR && !anonCtor) {
        String name;
        long pos;
        if (id instanceof IdentifierTree it) {
          name = it.getName().toString();
          pos = sp.getStartPosition(cu, it);
        } else if (id instanceof MemberSelectTree ms) {
          name = ms.getIdentifier().toString();
          pos = sp.getEndPosition(cu, ms) - name.length();
          scan(ms.getExpression(), null);
        } else {
          name = null;
          pos = -1;
        }
        if (name != null && pos >= 0 && pos + name.length() <= src.length() && src.startsWith(name, (int) pos)) emitElement(ctor, name, pos, "call");
      } else if (id != null && sp.getStartPosition(cu, id) >= 0 && src.startsWith(id instanceof IdentifierTree it2 ? it2.getName().toString() : "", (int) sp.getStartPosition(cu, id))) {
        scan(id, null);
      } else if (id instanceof MemberSelectTree) {
        scan(id, null);
      }
      scan(typeArgs, null);
      scan(t.getArguments(), null);
      scan(t.getClassBody(), null);
      return null;
    }

    @Override
    public Void visitAnnotation(AnnotationTree t, Void v) {
      scan(t.getAnnotationType(), null);
      for (ExpressionTree a : t.getArguments()) {
        if (a instanceof com.sun.source.tree.AssignmentTree as && as.getVariable() instanceof IdentifierTree id) {
          long pos = sp.getStartPosition(cu, id);
          if (pos >= 0 && src.startsWith(id.getName().toString(), (int) pos)) scan(id, null);
          scan(as.getExpression(), null);
        } else {
          scan(a, null);
        }
      }
      return null;
    }

    @Override
    public Void visitClass(ClassTree t, Void v) {
      Element e = trees.getElement(getCurrentPath());
      String name = t.getSimpleName().toString();
      long start = sp.getStartPosition(cu, t);
      long end = sp.getEndPosition(cu, t);
      boolean anonymous = e instanceof TypeElement te && te.getNestingKind() == javax.lang.model.element.NestingKind.ANONYMOUS;
      if (e != null && !name.isEmpty() && start >= 0 && !anonymous) {
        long kw = ((JCTree) t).pos;
        long namePos = -1;
        if (kw >= 0 && kw < src.length()) {
          Matcher m = CLASS_NAME.matcher(src.substring((int) kw, (int) Math.min(src.length(), kw + 4096)));
          if (m.find() && m.group(1).equals(name)) namePos = kw + m.start(1);
        }
        if (namePos < 0) {
          int idx = src.indexOf(name, (int) Math.max(0, kw));
          if (idx >= 0 && idx < end) namePos = idx;
        }
        if (namePos >= 0) {
          String id = emitElement(e, name, namePos, "def");
          if (id != null && end > start) fo.enclosing.add(new Object[] {line0(start), line0(end - 1), id});
        }
      }
      scan(t.getModifiers(), null);
      scan(t.getTypeParameters(), null);
      if (!anonymous) {
        scan(t.getExtendsClause(), null);
        scan(t.getImplementsClause(), null);
        scan(t.getPermitsClause(), null);
      }
      scan(t.getMembers(), null);
      return null;
    }

    @Override
    public Void visitMethod(MethodTree t, Void v) {
      Element e = trees.getElement(getCurrentPath());
      long start = sp.getStartPosition(cu, t);
      long end = sp.getEndPosition(cu, t);
      boolean anonOwner = e != null && e.getEnclosingElement() instanceof TypeElement owner && owner.getNestingKind() == javax.lang.model.element.NestingKind.ANONYMOUS;
      if (e != null && start >= 0 && elements.getOrigin(e) == Elements.Origin.EXPLICIT && !(anonOwner && e.getKind() == ElementKind.CONSTRUCTOR)) {
        long pos = ((JCTree) t).pos;
        String name = e.getKind() == ElementKind.CONSTRUCTOR ? Model.displayName(e) : t.getName().toString();
        if (pos >= 0) {
          String id = emitElement(e, name, pos, "def");
          if (id != null && end > start) fo.enclosing.add(new Object[] {line0(start), line0(end - 1), id});
        }
      }
      boolean generated = e == null || elements.getOrigin(e) != Elements.Origin.EXPLICIT || (anonOwner && e.getKind() == ElementKind.CONSTRUCTOR);
      scan(t.getModifiers(), null);
      scan(t.getTypeParameters(), null);
      scan(t.getReturnType(), null);
      scan(t.getReceiverParameter(), null);
      if (!generated) scan(t.getParameters(), null);
      scan(t.getThrows(), null);
      scan(t.getDefaultValue(), null);
      // a compact record constructor has an explicit body but synthetic params; an anonymous ctor has neither
      if (!(anonOwner && e != null && e.getKind() == ElementKind.CONSTRUCTOR)) scan(t.getBody(), null);
      return null;
    }

    @Override
    public Void visitVariable(VariableTree t, Void v) {
      Element e = trees.getElement(getCurrentPath());
      long pos = ((JCTree) t).pos;
      String name = t.getName().toString();
      if (e != null && pos >= 0 && !src.startsWith(name, (int) pos)) {
        long modsEnd = t.getModifiers() == null ? -1 : sp.getEndPosition(cu, t.getModifiers());
        Matcher m = Pattern.compile("\\b" + Pattern.quote(name) + "\\b").matcher(src);
        if (m.find((int) Math.max(pos, modsEnd)) && m.start() < sp.getEndPosition(cu, t)) pos = m.start();
        else if (e.getKind() == ElementKind.PARAMETER) return null; // synthetic (anonymous/record ctor) parameter
      }
      if (e != null && pos >= 0 && elements.getOrigin(e) == Elements.Origin.EXPLICIT) {
        emitElement(e, name, pos, "def");
      }
      scan(t.getModifiers(), null);
      scan(t.getType(), null);
      scan(t.getNameExpression(), null);
      scan(t.getInitializer(), null);
      return null;
    }

    @Override
    public Void visitTypeParameter(TypeParameterTree t, Void v) {
      Element e = trees.getElement(getCurrentPath());
      long pos = sp.getStartPosition(cu, t);
      if (e != null && pos >= 0) {
        // annotations precede the name
        int idx = src.indexOf(t.getName().toString(), (int) pos);
        if (idx >= 0) emitElement(e, t.getName().toString(), idx, "def");
      }
      scan(t.getAnnotations(), null);
      scan(t.getBounds(), null);
      return null;
    }

    void emit(Tree t, String name, long pos) {
      if (pos < 0) return;
      if (name.equals("this") || name.equals("super") || name.equals("class") || name.equals("<error>")) return;
      Element e = trees.getElement(getCurrentPath());
      if (e == null || isErroneous(e)) {
        bump("unresolved");
        return;
      }
      TypeElement top = Model.topLevel(e);
      if (top != null && top.getQualifiedName().contentEquals("Array")) return; // javac's synthetic array class (length, clone)
      String role;
      if (forcedRole != null) role = forcedRole;
      else if (importMode) role = "import";
      else role = roleOf(e, t);
      emitElement(e, name, pos, role);
    }

    String roleOf(Element e, Tree t) {
      switch (e.getKind()) {
        case METHOD, CONSTRUCTOR: {
          TreePath parent = getCurrentPath().getParentPath();
          if (parent != null && parent.getLeaf() instanceof MethodInvocationTree mi && mi.getMethodSelect() == t) return "call";
          return "ref";
        }
        case FIELD, ENUM_CONSTANT, RECORD_COMPONENT:
          return "field";
        case PARAMETER, LOCAL_VARIABLE, RESOURCE_VARIABLE, EXCEPTION_PARAMETER, BINDING_VARIABLE:
          return "local";
        case CLASS, INTERFACE, ENUM, RECORD, ANNOTATION_TYPE, TYPE_PARAMETER:
          return "type";
        default:
          return "ref";
      }
    }

    /** Record an occurrence of `e` at `pos` (name must match the source text there). */
    String emitElement(Element e, String name, long pos, String role) {
      if (isErroneous(e)) {
        bump("unresolved");
        return null;
      }
      if (pos < 0 || pos + name.length() > src.length() || !src.startsWith(name, (int) pos)) {
        bump("positionMismatch");
        if (mismatches.size() < 2000) mismatches.add(rel + ":" + (pos < 0 ? "?" : line0(pos) + 1) + " " + e.getKind() + "/" + (getCurrentPath() == null ? "?" : getCurrentPath().getLeaf().getKind()) + " " + name + " → " + (pos < 0 ? "" : src.substring((int) Math.max(0, pos), (int) Math.min(src.length(), pos + name.length() + 8)).replace("\n", "⏎")));
        return null;
      }
      String id = idFor(e);
      if (id == null) {
        bump("unidentified");
        return null;
      }
      int l = line0(pos);
      int c = col(pos);
      fo.occSym.add(id);
      fo.occRole.add(role);
      fo.occurrences.add(new long[] {l, c, name.length()});
      fo.symbolIds.add(id);
      bump("occurrences");
      return id;
    }

    /** id for any element: locals get a per-file id at their declaration. */
    String idFor(Element e) {
      switch (e.getKind()) {
        case PARAMETER, LOCAL_VARIABLE, RESOURCE_VARIABLE, EXCEPTION_PARAMETER, BINDING_VARIABLE, TYPE_PARAMETER: {
          String known = localIds.get(e);
          if (known != null) return known;
          TreePath decl = trees.getPath(e);
          if (decl == null) return null;
          CompilationUnitTree dcu = decl.getCompilationUnit();
          long dpos = decl.getLeaf() instanceof JCTree jc ? jc.pos : sp.getStartPosition(dcu, decl.getLeaf());
          if (dpos < 0) return null;
          if (decl.getLeaf() instanceof TypeParameterTree tp) {
            String s;
            try {
              s = dcu.getSourceFile().getCharContent(true).toString();
            } catch (IOException ex) {
              return null;
            }
            int idx = s.indexOf(tp.getName().toString(), (int) dpos);
            if (idx >= 0) dpos = idx;
          }
          LineMap dlm = dcu.getLineMap();
          String drel = relPath(dcu);
          if (drel == null) return null;
          int dl = (int) dlm.getLineNumber(dpos) - 1;
          int dc = (int) (dpos - dlm.getStartPosition(dlm.getLineNumber(dpos)));
          String id = "local:" + drel + "#" + e.getSimpleName() + "@" + dl + ":" + dc;
          localIds.put(e, id);
          if (!fo.locals.containsKey(id) && drel.equals(rel)) fo.locals.put(id, buildLocal(e, id, drel, dl + 1));
          return id;
        }
        default: {
          if (e.getKind() == ElementKind.PACKAGE && packageOrigin((PackageElement) e) == null) return null;
          String id;
          try {
            id = Model.idOf(elements, types, e);
          } catch (RuntimeException ex) {
            id = null;
          }
          if (id == null) return null;
          note(id, e);
          level0.add(id);
          return id;
        }
      }
    }
  }

  /** declared in a source file of the clone (this module or a reactor sibling) */
  boolean isCorpusElement(Element e) {
    TypeElement top = Model.topLevel(e);
    if (top == null) return false;
    TreePath tp = trees.getPath(top);
    if (tp == null) return false;
    URI u = tp.getCompilationUnit().getSourceFile().toUri();
    return "file".equals(u.getScheme()) && Path.of(u).toAbsolutePath().normalize().startsWith(root);
  }

  /** an element of an unresolved (error) type, or one declared inside such a type */
  boolean isErroneous(Element e) {
    try {
      for (Element cur = e; cur != null && !(cur instanceof PackageElement) && cur.getKind() != ElementKind.MODULE; cur = cur.getEnclosingElement()) {
        if (cur instanceof TypeElement te && (te.asType().getKind() == TypeKind.ERROR || te.getSimpleName().length() == 0 && te.getNestingKind() != javax.lang.model.element.NestingKind.ANONYMOUS)) return true;
        if (cur.asType() != null && cur.asType().getKind() == TypeKind.ERROR) return true;
      }
      return false;
    } catch (RuntimeException ex) {
      return true;
    }
  }

  void note(String id, Element e) {
    elementOf.putIfAbsent(id, e);
  }

  /** TypeRenderer callback: remember the element behind every rendered type id. */
  void noteType(String id, TypeElement te) {
    elementOf.putIfAbsent(id, te);
  }

  /* --------------------------- symbol building --------------------------- */

  /** Build (or rebuild from a source-attributed element) the record for `id`. */
  void ensure(String id, boolean full) {
    Element e = elementOf.get(id);
    if (e == null) return;
    Model.Sym prev = symbols.get(id);
    boolean hasSource = trees.getPath(e) != null;
    if (prev != null && prev.fromSource && !hasSource) return; // never downgrade a source record
    symbols.put(id, buildSym(e, id, full, hasSource));
  }

  Model.Sym buildSym(Element e, String id, boolean full, boolean hasSource) {
    Model.Sym s = new Model.Sym();
    s.id = id;
    s.kind = Model.kindOf(e);
    s.name = Model.displayName(e);
    s.qualifiedName = Model.qualifiedName(e);
    s.signature = Model.signatureText(tr, e, hasSource);
    s.exported = Model.exported(e);
    s.fromSource = hasSource;
    s.def = originOf(e, hasSource);
    Model.Doc doc = hasSource ? Model.docOf(docTrees.getDocCommentTree(e)) : null;
    if (doc != null && !doc.lines.isEmpty()) s.doc = new ArrayList<>(doc.lines);
    switch (e.getKind()) {
      case METHOD, CONSTRUCTOR -> s.sig = Model.sigOf(elements, types, tr, (ExecutableElement) e, hasSource, doc == null ? null : doc.params, doc == null ? null : doc.returns);
      case CLASS, INTERFACE, ENUM, RECORD, ANNOTATION_TYPE -> {
        TypeElement te = (TypeElement) e;
        Model.TypeInfo ti = new Model.TypeInfo();
        ti.shape = Model.shapeOf(te);
        for (TypeParameterElement tp : te.getTypeParameters()) ti.typeParams.add(Model.typeParamText(tr, tp));
        TypeMirror sup = te.getSuperclass();
        if (sup != null && sup.getKind() == TypeKind.DECLARED) {
          TypeElement se = (TypeElement) ((DeclaredType) sup).asElement();
          if (!se.getQualifiedName().contentEquals("java.lang.Object") && te.getKind() == ElementKind.CLASS) ti.extendsRefs.add(tr.render(sup));
        }
        for (TypeMirror it : te.getInterfaces()) {
          Model.TypeRef r = tr.render(it);
          (te.getKind() == ElementKind.INTERFACE ? ti.extendsRefs : ti.implementsRefs).add(r);
        }
        if (full) members(te, ti);
        s.type = ti;
      }
      case FIELD, ENUM_CONSTANT, RECORD_COMPONENT -> s.declaredType = tr.render(e.asType());
      default -> {}
    }
    return s;
  }

  /** Locals/params/type params: file-local records with a declared type (+ @param doc). */
  Model.Sym buildLocal(Element e, String id, String rel, int line1) {
    Model.Sym s = new Model.Sym();
    s.id = id;
    s.kind = Model.kindOf(e);
    s.name = e.getSimpleName().toString();
    s.signature = Model.signatureText(tr, e, true);
    s.exported = false;
    s.fromSource = true;
    s.def.where = "corpus";
    s.def.path = rel;
    s.def.line = line1;
    if (e.getKind() != ElementKind.TYPE_PARAMETER) s.declaredType = tr.render(e.asType());
    if (e.getKind() == ElementKind.PARAMETER && e.getEnclosingElement() instanceof ExecutableElement ex) {
      Model.Doc d = Model.docOf(docTrees.getDocCommentTree(ex));
      if (d != null && d.params.containsKey(s.name)) s.doc = List.of(d.params.get(s.name));
    }
    return s;
  }

  void members(TypeElement te, Model.TypeInfo ti) {
    // One row per member as the panel addresses it: name + erased signature.
    // getAllMembers() keeps a member that a subtype hides (static methods and
    // fields) or overrides — junit's TestCase.assertEquals hides Assert's, so
    // an AbstractTester card would carry 40 assertEquals rows twice. Java's own
    // rule decides which one survives: the most derived declaration wins.
    LinkedHashMap<String, Model.Member> byShape = new LinkedHashMap<>();
    Map<String, TypeElement> ownerOf = new HashMap<>();
    Map<String, Boolean> sourcedOf = new HashMap<>();
    boolean isObject = te.getQualifiedName().contentEquals("java.lang.Object");
    boolean corpusType = isCorpusElement(te);
    for (Element m : elements.getAllMembers(te)) {
      ElementKind k = m.getKind();
      if (k == ElementKind.STATIC_INIT || k == ElementKind.INSTANCE_INIT || k == ElementKind.RECORD_COMPONENT) continue;
      if (!(k.isField() || k == ElementKind.METHOD || k == ElementKind.CONSTRUCTOR || k.isClass() || k.isInterface())) continue;
      TypeElement owner = Model.declaringType(m);
      if (owner == null) continue;
      boolean declared = owner == te;
      if (!corpusType && !Model.exported(m)) continue; // stdlib/external cards: public/protected API only
      if (!declared) {
        if (k == ElementKind.CONSTRUCTOR) continue;
        if (m.getModifiers().contains(Modifier.PRIVATE)) continue;
        if (!isObject && owner.getQualifiedName().contentEquals("java.lang.Object")) continue;
      }
      if (elements.getOrigin(m) == Elements.Origin.SYNTHETIC) continue;
      String simple = m.getSimpleName().toString();
      if (simple.startsWith("lambda$") || simple.contains("$") || simple.equals("<clinit>")) continue;
      String id;
      try {
        if (isErroneous(m)) continue;
        id = Model.idOf(elements, types, m);
      } catch (RuntimeException ex) {
        continue;
      }
      if (id == null) continue;
      note(id, m);
      boolean hasSource = trees.getPath(m) != null;
      Model.Member mm = new Model.Member();
      mm.name = Model.displayName(m);
      mm.kind = Model.memberKindOf(m);
      mm.exported = Model.exported(m);
      mm.isStatic = m.getModifiers().contains(Modifier.STATIC);
      mm.symbol = id;
      Model.Doc d = hasSource ? Model.docOf(docTrees.getDocCommentTree(m)) : null;
      if (d != null && d.firstLine() != null && !d.firstLine().isEmpty()) mm.doc = d.firstLine();
      if (m instanceof ExecutableElement ex) {
        mm.sig = Model.sigOf(elements, types, tr, ex, hasSource, d == null ? null : d.params, d == null ? null : d.returns);
        mm.sig.receiver = null; // the row already sits under its type
      } else if (m instanceof VariableElement) {
        mm.sigText = Model.signatureText(tr, m, hasSource);
        mm.type = tr.render(m.asType());
      }
      String shape = mm.kind + " " + mm.name;
      if (m instanceof ExecutableElement) {
        // erased PARAMETER types only: Java forbids two methods with one name
        // and one parameter erasure in a class, and a covariant return (of() →
        // ImmutableSetMultimap vs ImmutableMultimap) still overrides/hides.
        StringBuilder sb = new StringBuilder("(");
        for (TypeMirror pt : ((ExecutableType) types.erasure(m.asType())).getParameterTypes()) {
          if (sb.length() > 1) sb.append(',');
          sb.append(pt.toString());
        }
        shape += sb.append(')').toString();
      }
      Model.Member prev = byShape.get(shape);
      if (prev != null && !moreDerived(owner, ownerOf.get(shape), hasSource, sourcedOf.get(shape), id, prev.symbol)) {
        continue;
      }
      byShape.put(shape, mm);
      ownerOf.put(shape, owner);
      sourcedOf.put(shape, hasSource);
    }
    List<Model.Member> out = new ArrayList<>(byShape.values());
    out.sort((a, b) -> {
      int ea = a.exported ? 0 : 1, eb = b.exported ? 0 : 1;
      if (ea != eb) return ea - eb;
      int c = a.name.compareTo(b.name);
      return c != 0 ? c : a.symbol.compareTo(b.symbol);
    });
    ti.memberTotal = out.size();
    ti.members.addAll(out.size() > MEMBER_EMIT_CAP ? out.subList(0, MEMBER_EMIT_CAP) : out);
  }

  /**
   * Does the candidate declaration replace the one already collected for a
   * member shape? A strict subtype hides/overrides its supertype's declaration,
   * so it wins; between unrelated declarers (the same shape reached through two
   * interfaces) the one that has real source — parameter names and javadoc —
   * wins, and the symbol id breaks the last tie so the choice never depends on
   * getAllMembers() order.
   */
  boolean moreDerived(TypeElement owner, TypeElement prevOwner, boolean sourced, Boolean prevSourced, String id, String prevId) {
    if (prevOwner == null) return true;
    if (owner != prevOwner) {
      TypeMirror a = types.erasure(owner.asType()), b = types.erasure(prevOwner.asType());
      if (types.isSubtype(a, b)) return true;
      if (types.isSubtype(b, a)) return false;
    }
    if (sourced != (prevSourced != null && prevSourced)) return sourced;
    return id.compareTo(prevId) < 0;
  }

  /* -------------------------------- origin ------------------------------- */

  static final String ORACLE = "https://docs.oracle.com/en/java/javase/";

  Model.Def originOf(Element e, boolean hasSource) {
    Model.Def d = new Model.Def();
    if (e.getKind() == ElementKind.PACKAGE) {
      Model.Def pd = packageOrigin((PackageElement) e, d);
      if (pd != null) return pd;
      // unreachable: idFor drops the occurrence, so no symbol is ever built for
      // an unattributable package. Kept total, and counted so the claim is measured.
      bump("packageUnattributedEmitted");
      d.where = "corpus";
      d.path = ((PackageElement) e).getQualifiedName().toString().replace('.', '/');
      return d;
    }
    if (e.getKind() == ElementKind.MODULE) {
      d.where = "stdlib";
      d.module = e.getSimpleName().toString();
      d.version = "jdk " + jdkVersion;
      d.path = d.module + "/module-info.java";
      return d;
    }
    TypeElement top = Model.topLevel(e);
    if (top == null) {
      d.where = "corpus";
      return d;
    }
    PackageElement pkg = elements.getPackageOf(top);
    d.pkg = pkg.getQualifiedName().toString();
    String pkgPath = d.pkg.replace('.', '/');
    String topName = top.getSimpleName().toString();
    TreePath tp = trees.getPath(top);
    int line = 0;
    if (hasSource) {
      TreePath own = trees.getPath(e);
      if (own != null) {
        long pos = own.getLeaf() instanceof JCTree jc ? jc.pos : trees.getSourcePositions().getStartPosition(own.getCompilationUnit(), own.getLeaf());
        if (pos >= 0) line = (int) own.getCompilationUnit().getLineMap().getLineNumber(pos);
      }
    }
    if (tp != null) {
      URI u = tp.getCompilationUnit().getSourceFile().toUri();
      if ("file".equals(u.getScheme())) {
        Path p = Path.of(u).toAbsolutePath().normalize();
        if (p.startsWith(root)) {
          d.where = "corpus";
          d.path = root.relativize(p).toString().replace('\\', '/');
          if (line > 0) d.line = line;
          return d;
        }
        if (p.startsWith(jdkSrc)) {
          Path r = jdkSrc.relativize(p);
          String module = r.getName(0).toString();
          return stdlib(d, module, r.toString().replace('\\', '/'), line, e, pkgPath, top);
        }
      } else if ("jar".equals(u.getScheme())) {
        String s = u.toString(); // jar:file:///…/x-sources.jar!/com/…/Top.java
        int bang = s.indexOf("!/");
        String jarUri = s.substring(4, bang);
        String entry = s.substring(bang + 2);
        Path jar = Path.of(URI.create(jarUri)).toAbsolutePath().normalize();
        DepJar dj = jarBySources(jar);
        if (dj != null) return external(d, dj, entry, line, e, pkgPath, top);
      }
    }
    // class-file element
    ModuleElement mod = elements.getModuleOf(top);
    if (mod != null && !mod.isUnnamed()) {
      String module = mod.getQualifiedName().toString();
      return stdlib(d, module, module + "/" + pkgPath + "/" + topName + ".java", 0, e, pkgPath, top);
    }
    try {
      JavaFileObject jfo = fm.getJavaFileForInput(StandardLocation.CLASS_PATH, elements.getBinaryName(top).toString(), JavaFileObject.Kind.CLASS);
      if (jfo != null) {
        String s = jfo.toUri().toString();
        if (s.startsWith("jar:")) {
          int bang = s.indexOf("!/");
          Path jar = Path.of(URI.create(s.substring(4, bang))).toAbsolutePath().normalize();
          DepJar dj = jarByPath.get(jar.toString());
          if (dj != null) return external(d, dj, pkgPath + "/" + topName + ".java", 0, e, pkgPath, top);
          d.where = "external";
          d.module = jar.getFileName().toString();
          d.path = d.module + "/" + pkgPath + "/" + topName + ".java";
          return d;
        }
        if (s.startsWith("file:")) {
          Path p = Path.of(URI.create(s)).toAbsolutePath().normalize();
          if (p.startsWith(root)) {
            d.where = "corpus";
            d.path = root.relativize(p).toString().replace('\\', '/');
            return d;
          }
        }
      }
    } catch (IOException ex) {
      // fall through
    }
    d.where = "external";
    d.path = pkgPath + "/" + topName + ".java";
    bump("unknownOrigin");
    if (unknownOrigins.size() < 12) unknownOrigins.add(elements.getBinaryName(top).toString());
    return d;
  }

  DepJar jarBySources(Path sourcesJar) {
    String s = sourcesJar.toString();
    for (DepJar dj : classpath) {
      if (dj.sources() != null && m2.resolve(dj.sources()).toString().equals(s)) return dj;
    }
    return null;
  }

  Model.Def stdlib(Model.Def d, String module, String path, int line, Element e, String pkgPath, TypeElement top) {
    d.where = "stdlib";
    d.module = module;
    d.version = "jdk " + jdkVersion;
    d.path = path;
    if (line > 0) d.line = line;
    String major = jdkVersion.split("\\.")[0];
    d.url = ORACLE + major + "/docs/api/" + module + "/" + pkgPath + "/" + Model.TypeRenderer.nestedName(top) + ".html" + anchor(e);
    return d;
  }

  Model.Def external(Model.Def d, DepJar dj, String entry, int line, Element e, String pkgPath, TypeElement top) {
    d.where = "external";
    d.module = dj.group() + ":" + dj.artifact();
    d.version = dj.version();
    d.path = d.module + "@" + dj.version() + "/" + entry;
    if (line > 0) d.line = line;
    d.url = "https://javadoc.io/doc/" + dj.group() + "/" + dj.artifact() + "/" + dj.version() + "/" + pkgPath + "/" + Model.TypeRenderer.nestedName(top) + ".html" + anchor(e);
    return d;
  }

  String anchor(Element e) {
    switch (e.getKind()) {
      case METHOD, CONSTRUCTOR: {
        ExecutableElement ex = (ExecutableElement) e;
        StringBuilder sb = new StringBuilder("#");
        sb.append(e.getKind() == ElementKind.CONSTRUCTOR ? "%3Cinit%3E" : e.getSimpleName().toString()).append('(');
        boolean first = true;
        for (VariableElement p : ex.getParameters()) {
          if (!first) sb.append(',');
          first = false;
          sb.append(Model.erasedName(types, p.asType()));
        }
        return sb.append(')').toString();
      }
      case FIELD, ENUM_CONSTANT:
        return "#" + e.getSimpleName();
      default:
        return "";
    }
  }

  /**
   * Origin of a package, or null when the package has no single verifiable
   * declaring location. A package is a directory, and the only honest answers
   * are: a directory that exists in the clone, a JDK module that owns it, or
   * exactly one dependency jar that owns it. Intermediate segments of a
   * foreign package name (`com`, `org`, `java`, `com.google.common`) own no
   * such directory — attributing them to the clone would put a repo-relative
   * path in `def.path` that does not exist, so they get no symbol at all
   * (`idFor` drops the occurrence). Cached per package name: the recursive
   * classpath listing is the expensive part.
   */
  Model.Def packageOrigin(PackageElement pe) {
    String q = pe.getQualifiedName().toString();
    if (pkgOrigins.containsKey(q)) return pkgOrigins.get(q);
    Model.Def d = computePackageOrigin(pe, q);
    pkgOrigins.put(q, d);
    return d;
  }

  /** copy of the cached origin (callers own their Def), or null */
  Model.Def packageOrigin(PackageElement pe, Model.Def d) {
    Model.Def c = packageOrigin(pe);
    if (c == null) return null;
    d.where = c.where;
    d.path = c.path;
    d.line = c.line;
    d.pkg = c.pkg;
    d.module = c.module;
    d.version = c.version;
    d.url = c.url;
    return d;
  }

  Model.Def computePackageOrigin(PackageElement pe, String q) {
    Model.Def d = new Model.Def();
    String pkgPath = q.replace('.', '/');
    d.pkg = q;
    if (q.isEmpty()) return null; // unnamed package: no declaring directory
    for (String r : sourceRoots) {
      Path dir = root.resolve(r).resolve(pkgPath);
      if (Files.isDirectory(dir)) {
        d.where = "corpus";
        d.path = root.relativize(dir).toString().replace('\\', '/');
        return d;
      }
    }
    for (String r : siblingRoots) {
      Path dir = root.resolve(r).resolve(pkgPath);
      if (Files.isDirectory(dir)) {
        d.where = "corpus";
        d.path = root.relativize(dir).toString().replace('\\', '/');
        return d;
      }
    }
    ModuleElement mod = elements.getModuleOf(pe);
    if (mod != null && !mod.isUnnamed()) {
      String module = mod.getQualifiedName().toString();
      d.where = "stdlib";
      d.module = module;
      d.version = "jdk " + jdkVersion;
      d.path = module + "/" + pkgPath;
      d.url = ORACLE + jdkVersion.split("\\.")[0] + "/docs/api/" + module + "/" + pkgPath + "/package-summary.html";
      return d;
    }
    try {
      for (JavaFileObject jfo : fm.list(StandardLocation.CLASS_PATH, q, Set.of(JavaFileObject.Kind.CLASS), false)) {
        String s = jfo.toUri().toString();
        if (s.startsWith("jar:")) {
          Path jar = Path.of(URI.create(s.substring(4, s.indexOf("!/")))).toAbsolutePath().normalize();
          DepJar dj = jarByPath.get(jar.toString());
          if (dj != null) {
            d.where = "external";
            d.module = dj.group() + ":" + dj.artifact();
            d.version = dj.version();
            d.path = d.module + "@" + dj.version() + "/" + pkgPath;
            d.url = "https://javadoc.io/doc/" + dj.group() + "/" + dj.artifact() + "/" + dj.version() + "/" + pkgPath + "/package-summary.html";
            return d;
          }
        }
        break;
      }
    } catch (IOException ex) {
      // ignore
    }
    // An intermediate segment of a foreign package name. Attribute it only when
    // exactly one owner claims it — one JDK module, or one dependency jar, never
    // both (`javax` lives in java.sql AND in jsr250-api; `org` in two jars).
    List<String> jdkMods = jdkModulesUnder(pkgPath);
    DepJar only = uniqueJarUnder(q);
    if (jdkMods.size() == 1 && only == null) {
      d.where = "stdlib";
      d.module = jdkMods.get(0);
      d.version = "jdk " + jdkVersion;
      d.path = d.module + "/" + pkgPath;
      return d;
    }
    if (only != null && jdkMods.isEmpty()) {
      d.where = "external";
      d.module = only.group() + ":" + only.artifact();
      d.version = only.version();
      d.path = d.module + "@" + only.version() + "/" + pkgPath;
      return d;
    }
    bump("packageUnattributed");
    return null;
  }

  /** JDK modules whose extracted src.zip tree contains this package directory (sorted). */
  List<String> jdkModulesUnder(String pkgPath) {
    List<String> mods = new ArrayList<>();
    if (jdkSrc == null || !Files.isDirectory(jdkSrc)) return mods;
    try (Stream<Path> s = Files.list(jdkSrc)) {
      for (Path m : (Iterable<Path>) s.sorted()::iterator) {
        if (Files.isDirectory(m.resolve(pkgPath))) mods.add(m.getFileName().toString());
      }
    } catch (IOException ex) {
      return mods;
    }
    return mods;
  }

  /** the single dependency jar holding classes under `q` (recursively), or null for none/several */
  DepJar uniqueJarUnder(String q) {
    DepJar found = null;
    try {
      for (JavaFileObject jfo : fm.list(StandardLocation.CLASS_PATH, q, Set.of(JavaFileObject.Kind.CLASS), true)) {
        String s = jfo.toUri().toString();
        if (!s.startsWith("jar:")) continue;
        int bang = s.indexOf("!/");
        if (bang < 0) continue;
        Path jar = Path.of(URI.create(s.substring(4, bang))).toAbsolutePath().normalize();
        DepJar dj = jarByPath.get(jar.toString());
        if (dj == null) continue;
        if (found == null) found = dj;
        else if (!coord(found).equals(coord(dj))) return null;
      }
    } catch (IOException ex) {
      return null;
    }
    return found;
  }

  static String coord(DepJar j) { return j.group() + ":" + j.artifact() + ":" + j.version(); }

  /* ---------------------------- source passes ---------------------------- */

  void sourcePasses(List<String> cp) throws IOException {
    Set<String> wanted = new LinkedHashSet<>(level0);
    wanted.addAll(level1);
    Map<String, Set<Path>> jdkUnits = new TreeMap<>();           // module → files
    Map<DepJar, Set<String>> extEntries = new LinkedHashMap<>(); // sources jar → entries
    Set<String> declTypes = new LinkedHashSet<>();
    for (String id : wanted) {
      Element e = elementOf.get(id);
      if (e == null || e.getKind() == ElementKind.PACKAGE || e.getKind() == ElementKind.MODULE) continue;
      Model.Sym s = symbols.get(id);
      if (s == null || s.def == null || "corpus".equals(s.def.where) || s.fromSource) continue;
      TypeElement top = Model.topLevel(e);
      if (top == null) continue;
      String key = elements.getBinaryName(top).toString();
      if (!declTypes.add(key)) continue;
      String pkgPath = elements.getPackageOf(top).getQualifiedName().toString().replace('.', '/');
      String file = (pkgPath.isEmpty() ? "" : pkgPath + "/") + top.getSimpleName() + ".java";
      if ("stdlib".equals(s.def.where)) {
        Path p = jdkSrc.resolve(s.def.module).resolve(file);
        if (Files.isRegularFile(p)) jdkUnits.computeIfAbsent(s.def.module, k -> new TreeSet<>()).add(p);
        else bump("jdkSourceMissing");
      } else {
        DepJar dj = null;
        for (DepJar c : classpath) if ((c.group() + ":" + c.artifact()).equals(s.def.module) && c.version().equals(s.def.version)) dj = c;
        if (dj == null || dj.sources() == null) {
          bump("extSourceMissing");
          continue;
        }
        extEntries.computeIfAbsent(dj, k -> new TreeSet<>()).add(file);
      }
    }
    // JDK pass: one task per module, its explicit units patched into the module (javac accepts a single
    // --patch-module per task without --module-source-path); implicit references resolve to jrt class files
    for (Map.Entry<String, Set<Path>> en : jdkUnits.entrySet()) {
      List<String> opts = new ArrayList<>(List.of("-proc:none", "-implicit:none", "-Xlint:none", "-nowarn", "-encoding", "UTF-8", "-Xmaxerrs", "100000", "-Xmaxwarns", "0"));
      opts.add("--patch-module");
      opts.add(en.getKey() + "=" + jdkSrc.resolve(en.getKey()));
      if (!en.getKey().equals("java.base")) {
        opts.add("--add-modules");
        opts.add(en.getKey());
      }
      List<Path> units = new ArrayList<>(en.getValue());
      long t0 = System.nanoTime();
      long errBefore = stats.getOrDefault("errors", 0L);
      List<CompilationUnitTree> cus = analyze(opts, units, "jdk:" + en.getKey());
      rebuildFrom(cus, wanted);
      bump("jdkSourceFiles", units.size());
      log(String.format(Locale.ROOT, "jdk source pass %s: %d file(s), %d error diagnostic(s) in %.1fs", en.getKey(), units.size(), stats.getOrDefault("errors", 0L) - errBefore, (System.nanoTime() - t0) / 1e9));
    }
    // external pass: sources from -sources.jar zip filesystems, the same classpath
    if (!extEntries.isEmpty()) {
      List<FileSystem> open = new ArrayList<>();
      List<Path> units = new ArrayList<>();
      try {
        for (Map.Entry<DepJar, Set<String>> en : extEntries.entrySet()) {
          Path jar = m2.resolve(en.getKey().sources());
          FileSystem fs = FileSystems.newFileSystem(jar, (ClassLoader) null);
          open.add(fs);
          for (String entry : en.getValue()) {
            Path p = fs.getPath("/" + entry);
            if (Files.isRegularFile(p)) units.add(p);
            else bump("extSourceMissing");
          }
        }
        if (!units.isEmpty()) {
          List<String> opts = new ArrayList<>(List.of("-proc:none", "-implicit:none", "-Xlint:none", "-nowarn", "-encoding", "UTF-8", "-Xmaxerrs", "100000", "-Xmaxwarns", "0"));
          if (!cp.isEmpty()) opts.addAll(List.of("-cp", String.join(java.io.File.pathSeparator, cp)));
          long t0 = System.nanoTime();
          long errBefore = stats.getOrDefault("errors", 0L);
          List<CompilationUnitTree> cus = analyze(opts, units, "external");
          rebuildFrom(cus, wanted);
          bump("extSourceFiles", units.size());
          log(String.format(Locale.ROOT, "external source pass: %d file(s) from %d jar(s), %d error diagnostic(s) in %.1fs", units.size(), extEntries.size(), stats.getOrDefault("errors", 0L) - errBefore, (System.nanoTime() - t0) / 1e9));
        }
      } finally {
        for (FileSystem fs : open) {
          try { fs.close(); } catch (IOException ignored) { }
        }
      }
    }
  }

  /** After a source pass: rebuild every wanted record whose element now has source. */
  void rebuildFrom(List<CompilationUnitTree> cus, Set<String> wanted) {
    for (CompilationUnitTree cu : cus) {
      for (Tree t : cu.getTypeDecls()) {
        if (!(t instanceof ClassTree)) continue;
        Element e = trees.getElement(new TreePath(new TreePath(cu), t));
        if (e instanceof TypeElement te) rebuildType(te, wanted);
      }
    }
  }

  void rebuildType(TypeElement te, Set<String> wanted) {
    String id = Model.idOf(elements, types, te);
    if (id != null) {
      note(id, te);
      if (wanted.contains(id)) ensure(id, true);
    }
    for (Element m : te.getEnclosedElements()) {
      if (m instanceof TypeElement inner) {
        rebuildType(inner, wanted);
        continue;
      }
      String mid = Model.idOf(elements, types, m);
      if (mid == null) continue;
      note(mid, m);
      if (wanted.contains(mid)) ensure(mid, true);
    }
  }

  /* -------------------------------- output ------------------------------- */

  void write() throws IOException {
    Json j = new Json();
    j.beginObject();
    j.key("tool").value("javaintel " + VERSION);
    j.key("jdk").value(jdkVersion);
    j.key("module").value(moduleDir);
    j.key("files").beginArray();
    for (FileOut fo : files.values()) {
      j.beginObject().key("path").value(fo.path);
      Set<String> ids = new TreeSet<>(fo.symbolIds);
      for (Object[] en : fo.enclosing) ids.add((String) en[2]);
      j.strings("symbols", ids);
      j.key("occurrences").beginArray();
      Integer[] order = new Integer[fo.occurrences.size()];
      for (int i = 0; i < order.length; i++) order[i] = i;
      java.util.Arrays.sort(order, (a, b) -> {
        long[] x = fo.occurrences.get(a), y = fo.occurrences.get(b);
        if (x[0] != y[0]) return Long.compare(x[0], y[0]);
        if (x[1] != y[1]) return Long.compare(x[1], y[1]);
        return fo.occSym.get(a).compareTo(fo.occSym.get(b));
      });
      for (int i : order) {
        long[] o = fo.occurrences.get(i);
        j.beginObject().key("line").value(o[0]).key("col").value(o[1]).key("len").value(o[2]).key("sym").value(fo.occSym.get(i)).key("role").value(fo.occRole.get(i)).endObject();
      }
      j.endArray();
      j.key("enclosing").beginArray();
      fo.enclosing.sort((a, b) -> {
        int c = Integer.compare((int) a[0], (int) b[0]);
        if (c != 0) return c;
        c = Integer.compare((int) a[1], (int) b[1]);
        return c != 0 ? c : ((String) a[2]).compareTo((String) b[2]);
      });
      for (Object[] en : fo.enclosing) j.beginObject().key("line").value((int) en[0]).key("endLine").value((int) en[1]).key("sym").value((String) en[2]).endObject();
      j.endArray();
      j.key("locals").beginObject();
      for (Model.Sym s : fo.locals.values()) {
        j.key(s.id);
        writeSym(j, s);
      }
      j.endObject();
      j.endObject();
    }
    j.endArray();
    j.key("symbols").beginObject();
    for (Map.Entry<String, Model.Sym> en : new TreeMap<>(symbols).entrySet()) {
      j.key(en.getKey());
      writeSym(j, en.getValue());
    }
    j.endObject();
    j.key("stats").beginObject();
    stats.put("symbols", (long) symbols.size());
    stats.put("level0", (long) level0.size());
    stats.put("level1", (long) level1.size());
    stats.put("files", (long) files.size());
    for (Map.Entry<String, Long> en : stats.entrySet()) j.key(en.getKey()).value(en.getValue());
    j.endObject();
    j.strings("firstErrors", firstErrors);
    j.strings("mismatches", mismatches);
    j.strings("unknownOrigins", unknownOrigins);
    j.endObject();
    Files.createDirectories(out.toAbsolutePath().getParent());
    Files.writeString(out, j.toString() + "\n", StandardCharsets.UTF_8);
  }

  static void writeRef(Json j, Model.TypeRef r) {
    j.beginObject().key("text").value(r.text);
    if (r.symbol != null) j.key("symbol").value(r.symbol);
    boolean single = r.parts.size() == 1 && r.parts.get(0).start() == 0 && r.parts.get(0).end() == r.text.length() && r.parts.get(0).symbol().equals(r.symbol);
    if (!r.parts.isEmpty() && !single) {
      j.key("parts").beginArray();
      for (Model.Part p : r.parts) j.beginObject().key("text").value(p.text()).key("symbol").value(p.symbol()).key("at").beginArray().value(p.start()).value(p.end()).endArray().endObject();
      j.endArray();
    }
    j.endObject();
  }

  static void writeParam(Json j, Model.Param p) {
    j.beginObject();
    if (p.name != null) j.key("name").value(p.name);
    if (p.type != null) { j.key("type"); writeRef(j, p.type); }
    if (p.variadic) j.key("variadic").value(true);
    if (p.doc != null && !p.doc.isEmpty()) j.key("doc").value(p.doc);
    j.endObject();
  }

  static void writeSig(Json j, Model.Sig s) {
    j.beginObject();
    if (s.keyword != null) j.key("keyword").value(s.keyword);
    if (!s.modifiers.isEmpty()) j.strings("modifiers", s.modifiers);
    if (s.receiver != null) { j.key("receiver"); writeParam(j, s.receiver); }
    if (!s.typeParams.isEmpty()) j.strings("typeParams", s.typeParams);
    j.key("params").beginArray();
    for (Model.Param p : s.params) writeParam(j, p);
    j.endArray();
    j.key("returns").beginArray();
    for (Model.Param p : s.returns) writeParam(j, p);
    j.endArray();
    j.endObject();
  }

  static void writeSym(Json j, Model.Sym s) {
    j.beginObject();
    j.key("id").value(s.id).key("kind").value(s.kind).key("name").value(s.name);
    if (s.qualifiedName != null) j.key("qualifiedName").value(s.qualifiedName);
    j.key("signature").value(s.signature);
    if (s.doc != null && !s.doc.isEmpty()) j.strings("doc", s.doc);
    j.key("def").beginObject().key("where").value(s.def.where == null ? "corpus" : s.def.where).key("path").value(s.def.path == null ? "" : s.def.path);
    if (s.def.line > 0) j.key("line").value(s.def.line);
    if (s.def.pkg != null) j.key("pkg").value(s.def.pkg);
    if (s.def.module != null) j.key("module").value(s.def.module);
    if (s.def.version != null) j.key("version").value(s.def.version);
    if (s.def.url != null) j.key("url").value(s.def.url);
    j.endObject();
    if (s.sig != null) { j.key("sig"); writeSig(j, s.sig); }
    if (s.type != null) {
      Model.TypeInfo t = s.type;
      j.key("type").beginObject().key("shape").value(t.shape);
      if (!t.extendsRefs.isEmpty()) { j.key("extends").beginArray(); for (Model.TypeRef r : t.extendsRefs) writeRef(j, r); j.endArray(); }
      if (!t.implementsRefs.isEmpty()) { j.key("implements").beginArray(); for (Model.TypeRef r : t.implementsRefs) writeRef(j, r); j.endArray(); }
      if (!t.typeParams.isEmpty()) j.strings("typeParams", t.typeParams);
      j.key("members").beginArray();
      for (Model.Member m : t.members) {
        j.beginObject().key("name").value(m.name).key("kind").value(m.kind);
        if (m.type != null) { j.key("type"); writeRef(j, m.type); }
        if (m.sig != null) { j.key("sig"); writeSig(j, m.sig); }
        if (m.sigText != null) j.key("sigText").value(m.sigText);
        if (m.doc != null) j.key("doc").value(m.doc);
        if (m.symbol != null) j.key("symbol").value(m.symbol);
        j.key("exported").value(m.exported);
        if (m.isStatic) j.key("static").value(true);
        j.endObject();
      }
      j.endArray();
      j.key("memberTotal").value(t.memberTotal);
      j.endObject();
    }
    if (s.declaredType != null) { j.key("declaredType"); writeRef(j, s.declaredType); }
    j.key("exported").value(s.exported);
    j.endObject();
  }
}
