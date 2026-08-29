// SPDX-License-Identifier: AGPL-3.0-only
/*
 * kintel — the Kotlin source-set extractor of the typecode.sh context panel
 * (plan v3, intel-spec v1+v2). ONE process per repository: a Kotlin Analysis
 * API (K2) standalone session over every JVM compilation of the clone (source
 * roots + the Gradle-resolved jar classpath + a pinned JDK), then for every
 * served file every simple-name reference and every declaration name →
 * occurrence (0-based line, UTF-16 col, len, symbol id, role), `enclosing`
 * ranges, and one record per symbol: kind, one-line signature, structured
 * `sig`, `type` shape + members (declared AND inherited, cap 60), declared
 * type, KDoc (+ per-param `@param`), origin (corpus / stdlib / external) with
 * module, version and url. Library KDoc + declaration lines come from the
 * unpacked `-sources.jar`s (a resolution-free PSI index keyed by fq name +
 * receiver + parameter types).
 *
 * Deterministic by construction: every map is sorted before writing, no
 * timestamps, no absolute paths (repo-relative, `<g>:<a>@<v>/<path>`,
 * `$JDK/<module>/<path>`), the JDK version and the Kotlin compiler version
 * are recorded in `tool`.
 *
 *   java -Xmx4g -cp kintel.jar:analysis-kotlin-symbols-2.2.0.jar KintelKt <config.json> <out.json>
 *
 * config.json (written by the adapter):
 *   { "repoRoot": "/abs/clone", "repoUrl": "https://github.com/x/y", "commit": "sha",
 *     "jdkHome": "/abs/jdk", "jdkVersion": "21.0.12.1", "files": ["rel/path.kt", …],
 *     "compilations": [ { "id": ":clikt/main", "sourceRoots": ["clikt/src/commonMain/kotlin", …],
 *                         "friends": [":clikt/main"], "projects": [":clikt/main"], "libs": ["g:a:v", …] } ],
 *     "artifacts": { "g:a:v": { "jar": "/abs/x.jar", "sources": "/abs/unpacked-sources-dir" | null } } }
 */
@file:OptIn(
    org.jetbrains.kotlin.analysis.api.KaExperimentalApi::class,
    org.jetbrains.kotlin.analysis.api.KaImplementationDetail::class,
    org.jetbrains.kotlin.analysis.api.KaIdeApi::class,
    org.jetbrains.kotlin.analysis.api.KaPlatformInterface::class,
    org.jetbrains.kotlin.analysis.api.KaNonPublicApi::class,
)

import com.intellij.openapi.editor.Document
import com.intellij.openapi.util.Disposer
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.jetbrains.kotlin.analysis.api.KaSession
import org.jetbrains.kotlin.analysis.api.analyze
import org.jetbrains.kotlin.analysis.api.projectStructure.KaBuiltinsModule
import org.jetbrains.kotlin.analysis.api.projectStructure.KaLibraryModule
import org.jetbrains.kotlin.analysis.api.projectStructure.KaModule
import org.jetbrains.kotlin.analysis.api.projectStructure.KaSourceModule
import org.jetbrains.kotlin.analysis.api.renderer.types.impl.KaTypeRendererForSource
import org.jetbrains.kotlin.analysis.api.standalone.buildStandaloneAnalysisAPISession
import org.jetbrains.kotlin.analysis.api.symbols.*
import org.jetbrains.kotlin.analysis.api.symbols.markers.KaNamedSymbol
import org.jetbrains.kotlin.analysis.api.symbols.markers.KaTypeParameterOwnerSymbol
import org.jetbrains.kotlin.analysis.api.types.*
import org.jetbrains.kotlin.analysis.project.structure.builder.buildKtLibraryModule
import org.jetbrains.kotlin.analysis.project.structure.builder.buildKtSdkModule
import org.jetbrains.kotlin.analysis.project.structure.builder.buildKtSourceModule
import org.jetbrains.kotlin.idea.references.mainReference
import org.jetbrains.kotlin.kdoc.psi.impl.KDocTag
import org.jetbrains.kotlin.name.ClassId
import org.jetbrains.kotlin.name.FqName
import org.jetbrains.kotlin.platform.jvm.JvmPlatforms
import org.jetbrains.kotlin.psi.*
import org.jetbrains.kotlin.psi.psiUtil.collectDescendantsOfType
import org.jetbrains.kotlin.psi.psiUtil.getStrictParentOfType
import org.jetbrains.kotlin.types.Variance
import java.io.File
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.TreeMap
import java.util.zip.ZipFile

const val KINTEL_VERSION = "0.1.0"
const val MEMBER_CAP = 60
const val DOC_LINES = 12

/* ------------------------------------------------------------------------ */
/* configuration                                                             */
/* ------------------------------------------------------------------------ */

class Artifact(val coord: String, val jar: Path, val sources: Path?) {
    val group = coord.substringBefore(':')
    val name = coord.substringAfter(':').substringBefore(':')
    val version = coord.substringAfterLast(':')
    val isStdlib = group == "org.jetbrains.kotlin" &&
        (name.startsWith("kotlin-stdlib") || name.startsWith("kotlin-reflect") || name.startsWith("kotlin-test"))
}

class Compilation(val id: String, val sourceRoots: List<Path>, val friends: List<String>, val projects: List<String>, val libs: List<String>)

class Config(
    val repoRoot: Path,
    val repoUrl: String?,
    val commit: String?,
    val jdkHome: Path,
    val jdkVersion: String,
    val files: List<String>,
    val compilations: List<Compilation>,
    val artifacts: Map<String, Artifact>,
)

fun JsonElement?.str(): String? = (this as? JsonPrimitive)?.contentOrNull
fun JsonElement?.strs(): List<String> = (this as? JsonArray)?.mapNotNull { it.str() } ?: emptyList()

fun readConfig(path: String): Config {
    val o = Json.parseToJsonElement(File(path).readText()).jsonObject
    val root = Paths.get(o["repoRoot"].str()!!).toAbsolutePath().normalize()
    val artifacts = TreeMap<String, Artifact>()
    for ((coord, v) in o["artifacts"]?.jsonObject ?: JsonObject(emptyMap())) {
        val a = v.jsonObject
        artifacts[coord] = Artifact(coord, Paths.get(a["jar"].str()!!), a["sources"].str()?.let { Paths.get(it) })
    }
    val comps = (o["compilations"] as JsonArray).map { e ->
        val c = e.jsonObject
        Compilation(
            c["id"].str()!!,
            c["sourceRoots"].strs().map { root.resolve(it) }.filter { Files.isDirectory(it) },
            c["friends"].strs(), c["projects"].strs(), c["libs"].strs(),
        )
    }
    return Config(
        root, o["repoUrl"].str(), o["commit"].str(),
        Paths.get(o["jdkHome"].str()!!), o["jdkVersion"].str() ?: "",
        o["files"].strs(), comps, artifacts,
    )
}

/* ------------------------------------------------------------------------ */
/* JSON output (fixed key order = insertion order; callers sort)             */
/* ------------------------------------------------------------------------ */

fun jstr(s: String): String {
    val sb = StringBuilder("\"")
    for (ch in s) {
        when (ch) {
            '"' -> sb.append("\\\""); '\\' -> sb.append("\\\\"); '\n' -> sb.append("\\n"); '\r' -> sb.append("\\r"); '\t' -> sb.append("\\t")
            else -> if (ch < ' ') sb.append(String.format("\\u%04x", ch.code)) else sb.append(ch)
        }
    }
    return sb.append('"').toString()
}

fun jwrite(sb: StringBuilder, v: Any?) {
    when (v) {
        null -> sb.append("null")
        is String -> sb.append(jstr(v))
        is Boolean, is Int, is Long -> sb.append(v.toString())
        is Map<*, *> -> {
            sb.append('{'); var first = true
            for ((k, x) in v) { if (x == null) continue; if (!first) sb.append(','); first = false; sb.append(jstr(k as String)).append(':'); jwrite(sb, x) }
            sb.append('}')
        }
        is List<*> -> { sb.append('['); v.forEachIndexed { i, x -> if (i > 0) sb.append(','); jwrite(sb, x) }; sb.append(']') }
        else -> sb.append(jstr(v.toString()))
    }
}

/** ordered object with nulls dropped */
fun obj(vararg pairs: Pair<String, Any?>): LinkedHashMap<String, Any?> {
    val m = LinkedHashMap<String, Any?>()
    for ((k, v) in pairs) if (v != null) m[k] = v
    return m
}

/* ------------------------------------------------------------------------ */
/* library sources index (resolution-free PSI over unpacked -sources.jars)   */
/* ------------------------------------------------------------------------ */

class DocInfo(val lines: List<String>, val params: Map<String, String>, val returns: String?)

class SrcDecl(
    val path: String,        // "<g>:<a>@<v>/<path inside the sources jar>"
    val line: Int,           // 1-based line of the name identifier
    val kind: String,        // class | fun | val | var | typealias | ctor | entry
    val fq: String,          // fq name of the declaration (dotted), members as Outer.Inner.member
    val receiver: String?,   // short receiver type text without type args
    val params: List<String>,// short parameter type texts without type args (vararg marked)
    val doc: DocInfo?,
    val defaults: Map<String, String>,
    val modifiers: List<String>,
)

/** Strip generics/nullability/annotations from a type text to its head short name. */
fun headOf(t: String?): String? {
    if (t == null) return null
    var s = t.trim()
    s = s.replace(Regex("@\\w+(\\([^)]*\\))?\\s*"), "")
    s = s.substringBefore('<').trimEnd('?', '!').trim()
    if (s.startsWith("(")) return "(fn)"
    return s.substringAfterLast('.')
}

fun kdocOf(decl: KtDeclaration): DocInfo? {
    val kdoc = decl.docComment ?: return null
    val section = kdoc.getDefaultSection()
    val lines = section.getContent().trim().lines().map { it.trimEnd() }
    val params = LinkedHashMap<String, String>()
    for (tag in section.findTagsByName("param") + section.findTagsByName("property")) {
        val n = tag.getSubjectName() ?: continue
        val c = tag.getContent().trim().replace(Regex("\\s+"), " ")
        if (c.isNotEmpty() && n !in params) params[n] = c
    }
    val ret = section.findTagsByName("return").firstOrNull()?.getContent()?.trim()?.replace(Regex("\\s+"), " ")?.ifEmpty { null }
    val body = lines.dropWhile { it.isBlank() }.dropLastWhile { it.isBlank() }
    if (body.isEmpty() && params.isEmpty() && ret == null) return null
    return DocInfo(body.take(DOC_LINES), params, ret)
}

fun declLine(doc: Document, d: KtNamedDeclaration): Int =
    doc.getLineNumber((d.nameIdentifier ?: d).textRange.startOffset) + 1

fun modifiersOf(d: KtModifierListOwner): List<String> {
    val ml = d.modifierList ?: return emptyList()
    return ml.text.replace(Regex("@\\w+(\\([^)]*\\))?"), "").split(Regex("\\s+")).filter { it.isNotEmpty() && it != "public" }
}

class SourceIndex {
    /** key: fq name → declarations (file order) */
    val byFq = HashMap<String, MutableList<SrcDecl>>()

    fun add(d: SrcDecl) { byFq.getOrPut(d.fq) { ArrayList() }.add(d) }

    fun indexFile(file: KtFile, doc: Document, pathTag: String) {
        fun walk(decls: List<KtDeclaration>, prefix: String) {
            for (d in decls) {
                when (d) {
                    is KtClassOrObject -> {
                        val name = d.name ?: continue
                        val fq = if (prefix.isEmpty()) name else "$prefix.$name"
                        add(SrcDecl(pathTag, declLine(doc, d), "class", fq, null, emptyList(), kdocOf(d), emptyMap(), modifiersOf(d)))
                        d.primaryConstructor?.let { pc ->
                            val ps = pc.valueParameters
                            add(SrcDecl(pathTag, doc.getLineNumber(pc.textRange.startOffset) + 1, "ctor", fq, null,
                                ps.map { (if (it.isVarArg) "vararg " else "") + (headOf(it.typeReference?.text) ?: "?") }, kdocOf(d),
                                ps.filter { it.defaultValue != null }.associate { it.name!! to it.defaultValue!!.text.replace(Regex("\\s+"), " ") }, emptyList()))
                            for (p in ps) if (p.hasValOrVar()) add(SrcDecl(pathTag, declLine(doc, p), "val", "$fq.${p.name}", null, emptyList(), kdocOf(p), emptyMap(), emptyList()))
                        }
                        if (d is KtClass && d.isEnum()) for (e in d.declarations.filterIsInstance<KtEnumEntry>()) {
                            add(SrcDecl(pathTag, declLine(doc, e), "entry", "$fq.${e.name}", null, emptyList(), kdocOf(e), emptyMap(), emptyList()))
                        }
                        walk(d.declarations.filter { it !is KtEnumEntry }, fq)
                        d.body?.let { }
                    }
                    is KtNamedFunction -> {
                        val name = d.name ?: continue
                        val fq = if (prefix.isEmpty()) name else "$prefix.$name"
                        add(SrcDecl(pathTag, declLine(doc, d), "fun", fq, headOf(d.receiverTypeReference?.text),
                            d.valueParameters.map { (if (it.isVarArg) "vararg " else "") + (headOf(it.typeReference?.text) ?: "?") }, kdocOf(d),
                            d.valueParameters.filter { it.defaultValue != null }.associate { it.name!! to it.defaultValue!!.text.replace(Regex("\\s+"), " ") }, modifiersOf(d)))
                    }
                    is KtProperty -> {
                        val name = d.name ?: continue
                        val fq = if (prefix.isEmpty()) name else "$prefix.$name"
                        add(SrcDecl(pathTag, declLine(doc, d), if (d.isVar) "var" else "val", fq, headOf(d.receiverTypeReference?.text), emptyList(), kdocOf(d), emptyMap(), modifiersOf(d)))
                    }
                    is KtTypeAlias -> {
                        val name = d.name ?: continue
                        val fq = if (prefix.isEmpty()) name else "$prefix.$name"
                        add(SrcDecl(pathTag, declLine(doc, d), "typealias", fq, null, emptyList(), kdocOf(d), emptyMap(), modifiersOf(d)))
                    }
                    is KtSecondaryConstructor -> {
                        add(SrcDecl(pathTag, doc.getLineNumber(d.textRange.startOffset) + 1, "ctor", prefix, null,
                            d.valueParameters.map { (if (it.isVarArg) "vararg " else "") + (headOf(it.typeReference?.text) ?: "?") }, kdocOf(d),
                            d.valueParameters.filter { it.defaultValue != null }.associate { it.name!! to it.defaultValue!!.text.replace(Regex("\\s+"), " ") }, emptyList()))
                    }
                    else -> {}
                }
            }
        }
        val pkg = file.packageFqName.asString()
        walk(file.declarations, pkg)
    }

    /** best match: same kind, receiver head, param heads; prefer documented; then path order */
    fun find(fq: String, kind: String, receiver: String?, params: List<String>?): SrcDecl? {
        val cands = byFq[fq] ?: return null
        val exact = cands.filter { c ->
            (c.kind == kind || (kind == "val" && c.kind == "var") || (kind == "var" && c.kind == "val")) &&
                (receiver == null || c.receiver == null || c.receiver == receiver) &&
                (params == null || c.params == params)
        }
        val pool = if (exact.isNotEmpty()) exact else cands.filter { it.kind == kind && (params == null || it.params.size == params.size) }
        return pool.sortedWith(compareBy({ it.doc == null }, { it.path }, { it.line })).firstOrNull()
    }
}

/* ------------------------------------------------------------------------ */
/* the extractor                                                             */
/* ------------------------------------------------------------------------ */

class Origin(val where: String, val module: String?, val version: String?, val pathPrefix: String, val urlBase: String?, val artifact: Artifact?)

class Extractor(val cfg: Config) {
    val symbols = TreeMap<String, LinkedHashMap<String, Any?>>()
    /** expansion level each record was last built at (lower = deeper) */
    val builtLevel = HashMap<String, Int>()
    val fileOut = TreeMap<String, LinkedHashMap<String, Any?>>()
    val stats = TreeMap<String, Int>()
    val srcIndex = SourceIndex()
    /** jar path → artifact */
    val artifactByJar = HashMap<Path, Artifact>()
    /** package fq name → artifact (first jar in coordinate order) or "jdk:<module>" */
    val pkgOwner = TreeMap<String, String>()
    /** JDK package → module name (from the jrt file system) */
    val jdkModuleOfPkg = TreeMap<String, String>()

    /** exact owner of a package, else the owner of its first descendant package (parents of library packages) */
    fun <V> prefixOwner(map: TreeMap<String, V>, pkg: String): V? {
        map[pkg]?.let { return it }
        val e = map.tailMap("$pkg.", true).firstEntry() ?: return null
        return if (e.key.startsWith("$pkg.")) e.value else null
    }
    fun jdkOrigin(module: String?) = Origin("stdlib", module ?: "jdk", cfg.jdkVersion, "\$JDK/", "https://docs.oracle.com/en/java/javase/${cfg.jdkVersion.substringBefore('.')}/docs/api/", null)
    val corpusPackages = HashSet<String>()
    /** package fq name → first (sorted) corpus file declaring it; parents map to their first descendant's file */
    val corpusPackageFile = TreeMap<String, String>()
    val stdlibVersion: String? = cfg.artifacts.values.firstOrNull { it.isStdlib && it.name == "kotlin-stdlib" }?.version
        ?: cfg.artifacts.values.firstOrNull { it.isStdlib }?.version
    val stdlibArtifact: Artifact? = cfg.artifacts.values.firstOrNull { it.isStdlib && it.name == "kotlin-stdlib" }

    fun bump(k: String, n: Int = 1) { stats[k] = (stats[k] ?: 0) + n }

    fun indexJars() {
        for (a in cfg.artifacts.values) {
            artifactByJar[a.jar.toAbsolutePath().normalize()] = a
            try {
                ZipFile(a.jar.toFile()).use { z ->
                    for (e in z.entries()) {
                        if (!e.name.endsWith(".class") || e.name.startsWith("META-INF")) continue
                        val pkg = e.name.substringBeforeLast('/', "").replace('/', '.')
                        pkgOwner.putIfAbsent(pkg, a.coord)
                    }
                }
            } catch (e: Exception) { bump("jarIndexErrors") }
        }
        try {
            val jrt = FileSystems.newFileSystem(java.net.URI.create("jrt:/"), mapOf("java.home" to cfg.jdkHome.toString()))
            val modules = jrt.getPath("/modules")
            Files.list(modules).use { ms ->
                for (m in ms.sorted()) {
                    val mod = m.fileName.toString()
                    Files.walk(m).use { ws ->
                        for (p in ws) {
                            if (!p.toString().endsWith(".class")) continue
                            val rel = m.relativize(p).toString()
                            val pkg = rel.substringBeforeLast('/', "").replace('/', '.')
                            jdkModuleOfPkg.putIfAbsent(pkg, mod)
                        }
                    }
                }
            }
        } catch (e: Exception) { bump("jrtIndexErrors"); System.err.println("kintel: jrt index failed: $e") }
    }

    fun indexLibrarySources(session: org.jetbrains.kotlin.analysis.api.standalone.StandaloneAnalysisAPISession) {
        val factory = KtPsiFactory(session.project)
        for (a in cfg.artifacts.values.sortedBy { it.coord }) {
            val dir = a.sources ?: continue
            if (!Files.isDirectory(dir)) continue
            var n = 0
            Files.walk(dir).use { ws ->
                for (p in ws.sorted()) {
                    if (!p.toString().endsWith(".kt")) continue
                    val rel = dir.relativize(p).toString().replace(File.separatorChar, '/')
                    val text = try { Files.readString(p).replace("\r\n", "\n").replace('\r', '\n') } catch (e: Exception) { continue }
                    val file = factory.createFile(p.fileName.toString(), text)
                    val doc = file.viewProvider.document ?: continue
                    srcIndex.indexFile(file, doc, "${a.group}:${a.name}@${a.version}/$rel")
                    n++
                }
            }
            bump("librarySourceFiles", n)
        }
    }

    /* ------------------------------ naming ------------------------------ */

    fun dokka(name: String): String = buildString { for (c in name) { if (c.isUpperCase()) { append('-'); append(c.lowercaseChar()) } else append(c) } }

    fun rel(p: PsiFile?): String? {
        val vf = p?.virtualFile ?: return null
        val abs = Paths.get(vf.path).toAbsolutePath().normalize()
        if (!abs.startsWith(cfg.repoRoot)) return null
        return cfg.repoRoot.relativize(abs).toString().replace(File.separatorChar, '/')
    }

    fun KaSession.pkgOf(sym: KaSymbol): String? = when (sym) {
        is KaPackageSymbol -> sym.fqName.asString()
        is KaClassLikeSymbol -> sym.classId?.packageFqName?.asString()
        is KaConstructorSymbol -> sym.containingClassId?.packageFqName?.asString()
        is KaCallableSymbol -> sym.callableId?.packageName?.asString()
        else -> null
    }

    fun KaSession.originOf(sym: KaSymbol): Origin {
        val module: KaModule? = try { sym.containingModule } catch (e: Throwable) { null }
        when (module) {
            is KaSourceModule -> return Origin("corpus", module.name, null, "", null, null)
            is KaLibraryModule -> {
                if (module.isSdk) return jdkOrigin(pkgOf(sym)?.let { prefixOwner(jdkModuleOfPkg, it) })
                val jar = module.binaryRoots.firstOrNull()?.toAbsolutePath()?.normalize()
                val a = jar?.let { artifactByJar[it] }
                if (a != null) return artifactOrigin(a)
                return Origin("external", module.libraryName, null, "${module.libraryName}/", null, null)
            }
            is KaBuiltinsModule -> return Origin("stdlib", "kotlin-stdlib", stdlibVersion, "kotlin-stdlib/", "https://kotlinlang.org/api/core/kotlin-stdlib/", stdlibArtifact)
            else -> {}
        }
        // packages and anything without a module: classify by package ownership
        // (a parent package belongs to whoever owns its first descendant: corpus first)
        val pkg = pkgOf(sym)
        if (pkg != null) {
            if (pkg in corpusPackages || corpusPackageFile.containsKey(pkg)) return Origin("corpus", null, null, "", null, null)
            prefixOwner(pkgOwner, pkg)?.let { coord -> cfg.artifacts[coord]?.let { return artifactOrigin(it) } }
            prefixOwner(jdkModuleOfPkg, pkg)?.let { return jdkOrigin(it) }
            if (pkg == "kotlin" || pkg.startsWith("kotlin.")) return Origin("stdlib", "kotlin-stdlib", stdlibVersion, "kotlin-stdlib/", "https://kotlinlang.org/api/core/kotlin-stdlib/", stdlibArtifact)
        }
        return Origin("corpus", null, null, "", null, null)
    }

    fun artifactOrigin(a: Artifact): Origin =
        if (a.isStdlib) Origin("stdlib", a.name, a.version, "${a.name}/", "https://kotlinlang.org/api/core/kotlin-stdlib/", a)
        else Origin("external", "${a.group}:${a.name}", a.version, "${a.group}:${a.name}@${a.version}/", externalUrlBase(a), a)

    fun externalUrlBase(a: Artifact): String = when {
        a.group == "org.jetbrains.kotlinx" && a.name.startsWith("kotlinx-coroutines") -> "https://kotlinlang.org/api/kotlinx.coroutines/${a.name.removeSuffix("-jvm")}/"
        a.group == "org.jetbrains.kotlinx" && a.name.startsWith("kotlinx-serialization") -> "https://kotlinlang.org/api/kotlinx.serialization/${a.name.removeSuffix("-jvm")}/"
        a.group == "org.jetbrains.kotlinx" && a.name.startsWith("kotlinx-datetime") -> "https://kotlinlang.org/api/kotlinx-datetime/${a.name.removeSuffix("-jvm")}/"
        else -> "https://central.sonatype.com/artifact/${a.group}/${a.name}/${a.version}"
    }

    fun classPathOf(id: ClassId?): String = id?.let { it.packageFqName.asString().let { p -> if (p.isEmpty()) "" else "$p/" } + it.relativeClassName.pathSegments().joinToString("/") { s -> dokka(s.asString()) } } ?: ""

    fun urlFor(o: Origin, sym: KaSymbol, pkg: String?, classId: ClassId?, member: String?): String? {
        val base = o.urlBase ?: return null
        if (o.where == "corpus") return null
        if (o.artifact == null && o.where == "stdlib" && o.module != "kotlin-stdlib" || base.startsWith("https://docs.oracle.com")) {
            // JDK: docs.oracle.com/…/api/<module>/<pkg path>/<Outer.Inner>.html
            val p = pkg ?: return null
            val mod = jdkModuleOfPkg[p] ?: return null
            val cls = classId?.relativeClassName?.asString() ?: return "$base$mod/${p.replace('.', '/')}/package-summary.html"
            return "$base$mod/${p.replace('.', '/')}/$cls.html"
        }
        if (!base.startsWith("https://kotlinlang.org")) return base
        val p = pkg ?: return base
        return when {
            classId != null && member != null -> "$base$p/${classId.relativeClassName.pathSegments().joinToString("/") { dokka(it.asString()) }}/${dokka(member)}.html"
            classId != null -> "$base$p/${classId.relativeClassName.pathSegments().joinToString("/") { dokka(it.asString()) }}/index.html"
            member != null -> "$base$p/${dokka(member)}.html"
            else -> "$base$p/index.html"
        }
    }

    fun KaSession.render(t: KaType): String = t.render(KaTypeRendererForSource.WITH_SHORT_NAMES, Variance.INVARIANT)
    fun KaSession.renderQ(t: KaType): String = try { t.render(KaTypeRendererForSource.WITH_QUALIFIED_NAMES, Variance.INVARIANT) } catch (e: Throwable) { render(t) }

    fun paramSigKey(p: KaValueParameterSymbol): String = (if (p.isVararg) "vararg " else "")

    /** Stable id of a symbol, or null for symbols we do not model. Locals need a position. */
    fun KaSession.idOf(sym: KaSymbol, localPos: (() -> String)?): String? = when (sym) {
        is KaPackageSymbol -> "pkg:" + sym.fqName.asString()
        is KaTypeAliasSymbol -> sym.classId?.let { "kt:" + it.asString() } ?: localPos?.let { "local:${it()}:${sym.name.asString()}" }
        is KaNamedClassSymbol -> sym.classId?.let { "kt:" + it.asString() } ?: localPos?.let { "local:${it()}:${sym.name.asString()}" }
        is KaAnonymousObjectSymbol -> null
        is KaClassSymbol -> sym.classId?.let { "kt:" + it.asString() }
        is KaConstructorSymbol -> {
            val params = "(" + sym.valueParameters.joinToString(",") { paramSigKey(it) + renderQ(it.returnType) } + ")"
            val cid = ctorClassId(sym)
            if (cid != null) "kt:" + cid.asString() + "#<init>" + params
            else {
                // constructor of a LOCAL class: hang it off the class's local id
                val owner = try { sym.containingDeclaration } catch (e: Throwable) { null }
                val oid = owner?.let { idOf(it, localPos ?: localPosOfPsi(it.psi)) }
                if (oid != null && oid.startsWith("local:")) "$oid#<init>$params" else null
            }
        }
        is KaSamConstructorSymbol -> sym.callableId?.let { "kt:" + it.asSingleFqName().asString().replace('.', '/') + "#sam" }
        is KaNamedFunctionSymbol -> {
            val cid = sym.callableId
            if (cid == null || sym.location == KaSymbolLocation.LOCAL) localPos?.let { "local:${it()}:${sym.name.asString()}" }
            else "kt:" + cidPath(cid) + "(" + (sym.receiverParameter?.let { renderQ(it.returnType) } ?: "") + ")(" + sym.valueParameters.joinToString(",") { paramSigKey(it) + renderQ(it.returnType) } + ")"
        }
        is KaSyntheticJavaPropertySymbol -> sym.callableId?.let { "kt:" + cidPath(it) + "." }
        is KaEnumEntrySymbol -> sym.callableId?.let { "kt:" + cidPath(it) + "." }
        is KaJavaFieldSymbol -> sym.callableId?.let { "kt:" + cidPath(it) + "." }
        is KaPropertySymbol -> {
            val cid = sym.callableId
            if (cid == null || sym.location == KaSymbolLocation.LOCAL) localPos?.let { "local:${it()}:${sym.name.asString()}" }
            else "kt:" + cidPath(cid) + (sym.receiverParameter?.let { "(" + renderQ(it.returnType) + ")" } ?: "") + "."
        }
        is KaLocalVariableSymbol -> localPos?.let { "local:${it()}:${sym.name.asString()}" }
        is KaValueParameterSymbol -> {
            val owner = try { sym.containingDeclaration } catch (e: Throwable) { null }
            val oid = owner?.let { idOf(it, localPos) }
            if (oid != null && !oid.startsWith("local:") && !oid.startsWith("pkg:")) "$oid/${sym.name.asString()}"
            else localPos?.let { "local:${it()}:${sym.name.asString()}" }
        }
        is KaReceiverParameterSymbol -> null
        is KaTypeParameterSymbol -> {
            val owner = try { sym.containingDeclaration } catch (e: Throwable) { null }
            val oid = owner?.let { idOf(it, localPos) }
            if (oid != null && !oid.startsWith("local:")) "$oid/[${sym.name.asString()}]" else localPos?.let { "local:${it()}:[${sym.name.asString()}]" }
        }
        is KaPropertyAccessorSymbol -> null
        is KaBackingFieldSymbol -> null
        is KaAnonymousFunctionSymbol -> null
        is KaDestructuringDeclarationSymbol -> null
        else -> null
    }

    fun KaSession.ctorClassId(c: KaConstructorSymbol): ClassId? =
        c.containingClassId
            ?: (try { c.originalConstructorIfTypeAliased?.containingClassId } catch (e: Throwable) { null })
            ?: (try { (c.containingDeclaration as? KaClassLikeSymbol)?.classId } catch (e: Throwable) { null })

    /**
     * A constructor is named after its class — that is the identifier the call
     * site spells (`C(…)`), and the intel check compares segment text against
     * the symbol name. A LOCAL class has no ClassId, so fall back to the
     * containing symbol's simple name and only then to `<init>`.
     */
    fun KaSession.ctorName(c: KaConstructorSymbol): String =
        ctorClassId(c)?.shortClassName?.asString()
            ?: (try { (c.containingDeclaration as? KaNamedSymbol)?.name?.asString() } catch (e: Throwable) { null })
            ?: "<init>"

    /** position closure of a declaration's name identifier (for local ids) */
    fun localPosOfPsi(psi: PsiElement?): (() -> String)? {
        val p = psi ?: return null
        val f = p.containingFile ?: return null
        val d = f.viewProvider.document ?: return null
        val rp = rel(f) ?: return null
        val el = (p as? KtNamedDeclaration)?.nameIdentifier ?: p
        val ln = d.getLineNumber(el.textRange.startOffset)
        return { "$rp:${ln + 1}:${el.textRange.startOffset - d.getLineStartOffset(ln)}" }
    }

    fun cidPath(cid: org.jetbrains.kotlin.name.CallableId): String {
        val cls = cid.classId
        return if (cls != null) cls.asString() + "#" + cid.callableName.asString()
        else cid.packageName.asString().replace('.', '/') + "/" + cid.callableName.asString()
    }

    /* ------------------------------ records ----------------------------- */

    fun KaSession.typeRef(t: KaType, level: Int): LinkedHashMap<String, Any?> {
        val text = render(t)
        val out = obj("text" to text)
        val head = headSymbol(t)
        if (head != null) {
            val hid = ensure(head, level + 1, null)
            if (hid != null) out["symbol"] = hid
        }
        val parts = ArrayList<LinkedHashMap<String, Any?>>()
        var from = 0
        val headName = (head as? KaNamedSymbol)?.name?.asString()
        if (headName != null) { val i = text.indexOf(headName); if (i >= 0) from = i + headName.length }
        for (arg in typeArgsOf(t)) {
            val at = render(arg)
            val i = text.indexOf(at, from)
            if (i < 0) continue
            val hs = headSymbol(arg)
            if (hs != null) {
                val pid = ensure(hs, level + 1, null)
                val hn = (hs as? KaNamedSymbol)?.name?.asString()
                if (pid != null && hn != null) {
                    val j = at.indexOf(hn)
                    if (j >= 0) parts.add(obj("text" to hn, "symbol" to pid, "at" to listOf(i + j, i + j + hn.length)))
                }
            }
            from = i + at.length
        }
        if (parts.isNotEmpty()) out["parts"] = parts.sortedBy { (it["at"] as List<*>)[0] as Int }
        return out
    }

    fun KaSession.typeArgsOf(t: KaType): List<KaType> = when (t) {
        is KaFunctionType -> (listOfNotNull(t.receiverType) + t.parameterTypes + listOf(t.returnType))
        is KaClassType -> t.typeArguments.mapNotNull { (it as? KaTypeArgumentWithVariance)?.type }
        is KaFlexibleType -> typeArgsOf(t.lowerBound)
        is KaDefinitelyNotNullType -> typeArgsOf(t.original)
        else -> emptyList()
    }

    fun KaSession.headSymbol(t: KaType): KaSymbol? = when (t) {
        is KaFunctionType -> null
        is KaClassType -> (t.abbreviation?.symbol) ?: t.symbol
        is KaTypeParameterType -> t.symbol
        is KaFlexibleType -> headSymbol(t.lowerBound)
        is KaDefinitelyNotNullType -> headSymbol(t.original)
        else -> null
    }

    fun KaSession.paramRec(p: KaValueParameterSymbol, level: Int, docs: Map<String, String>?, defaults: Map<String, String>?): LinkedHashMap<String, Any?> {
        val name = p.name.asString()
        val psi = p.psi as? KtParameter
        val dflt = psi?.defaultValue?.text?.replace(Regex("\\s+"), " ") ?: defaults?.get(name)
        return obj(
            "name" to name,
            "type" to typeRef(p.returnType, level),
            "default" to dflt,
            "variadic" to (if (p.isVararg) true else null),
            "optional" to (if (p.hasDefaultValue && dflt == null) true else null),
            "doc" to docs?.get(name),
        )
    }

    fun KaSession.sigOf(f: KaFunctionSymbol, level: Int, doc: DocInfo?, defaults: Map<String, String>?, keyword: String, modifiers: List<String>): LinkedHashMap<String, Any?> {
        val ret = f.returnType
        val returns = if (f is KaConstructorSymbol || ret.isUnitType) emptyList() else listOf(obj("type" to typeRef(ret, level), "doc" to doc?.returns))
        val tps = (f as? KaTypeParameterOwnerSymbol)?.typeParameters?.map { tpText(it) } ?: emptyList()
        return obj(
            "keyword" to keyword,
            "modifiers" to modifiers.ifEmpty { null },
            "receiver" to f.receiverParameter?.let { obj("type" to typeRef(it.returnType, level)) },
            "typeParams" to tps.ifEmpty { null },
            "params" to f.valueParameters.map { paramRec(it, level, doc?.params, defaults) },
            "returns" to returns,
        )
    }

    fun KaSession.tpText(tp: KaTypeParameterSymbol): String {
        val v = when (tp.variance) { Variance.IN_VARIANCE -> "in "; Variance.OUT_VARIANCE -> "out "; else -> "" }
        val bounds = tp.upperBounds.filter { !(it is KaClassType && it.classId == ClassId.fromString("kotlin/Any") && it.isMarkedNullable) }
        return (if (tp.isReified) "reified " else "") + v + tp.name.asString() + (if (bounds.isEmpty()) "" else " : " + bounds.joinToString(", ") { render(it) })
    }

    fun visibilityMods(d: KaDeclarationSymbol): List<String> {
        val out = ArrayList<String>()
        when (d.visibility) {
            KaSymbolVisibility.PRIVATE -> out.add("private"); KaSymbolVisibility.PROTECTED -> out.add("protected"); KaSymbolVisibility.INTERNAL -> out.add("internal")
            else -> {}
        }
        when (d.modality) { KaSymbolModality.ABSTRACT -> out.add("abstract"); KaSymbolModality.OPEN -> out.add("open"); KaSymbolModality.SEALED -> out.add("sealed"); else -> {} }
        if (d.isExpect) out.add("expect")
        if (d.isActual) out.add("actual")
        return out
    }

    fun funMods(f: KaNamedFunctionSymbol): List<String> {
        val out = ArrayList<String>(visibilityMods(f))
        if (f.isOverride) out.add("override")
        if (f.isSuspend) out.add("suspend")
        if (f.isInline) out.add("inline")
        if (f.isOperator) out.add("operator")
        if (f.isInfix) out.add("infix")
        if (f.isTailRec) out.add("tailrec")
        if (f.isExternal) out.add("external")
        if (f.isStatic) out.add("static")
        return out
    }

    fun KaSession.sigText(f: KaNamedFunctionSymbol): String {
        val mods = funMods(f).filter { it != "static" }.joinToString(" ").let { if (it.isEmpty()) "" else "$it " }
        val tps = f.typeParameters.let { if (it.isEmpty()) "" else "<" + it.joinToString(", ") { tp -> tpText(tp) } + "> " }
        val recv = f.receiverParameter?.let { render(it.returnType) + "." } ?: ""
        val params = f.valueParameters.joinToString(", ") { p ->
            (if (p.isVararg) "vararg " else "") + p.name.asString() + ": " + render(p.returnType) + (if (p.hasDefaultValue) " = …" else "")
        }
        val ret = if (f.returnType.isUnitType) "" else ": " + render(f.returnType)
        return "${mods}fun $tps$recv${f.name.asString()}($params)$ret"
    }

    fun KaSession.classSigText(c: KaClassSymbol): String {
        val name = (c as? KaNamedClassSymbol)?.name?.asString() ?: "<anonymous>"
        val mods = ArrayList<String>(visibilityMods(c).filter { it != "open" || c.classKind == KaClassKind.CLASS })
        if (c is KaNamedClassSymbol) { if (c.isData) mods.add("data"); if (c.isInline) mods.add("value"); if (c.isInner) mods.add("inner"); if (c.isFun) mods.add("fun") }
        val kw = when (c.classKind) {
            KaClassKind.INTERFACE -> "interface"; KaClassKind.ENUM_CLASS -> "enum class"; KaClassKind.ANNOTATION_CLASS -> "annotation class"
            KaClassKind.OBJECT -> "object"; KaClassKind.COMPANION_OBJECT -> "companion object"; else -> "class"
        }
        val tps = (c as? KaNamedClassSymbol)?.typeParameters?.let { if (it.isEmpty()) "" else "<" + it.joinToString(", ") { tp -> tpText(tp) } + ">" } ?: ""
        val supers = c.superTypes.filter { !(it is KaClassType && it.classId == ClassId.fromString("kotlin/Any")) && !(it is KaClassType && it.classId == ClassId.fromString("java/lang/Object")) }
        val sup = if (supers.isEmpty()) "" else " : " + supers.joinToString(", ") { render(it) }
        return (mods.joinToString(" ").let { if (it.isEmpty()) "" else "$it " }) + "$kw $name$tps$sup"
    }

    fun shapeOf(c: KaClassSymbol): String = when (c.classKind) {
        KaClassKind.INTERFACE -> "interface"; KaClassKind.ENUM_CLASS -> "enum"; KaClassKind.ANNOTATION_CLASS -> "class"
        KaClassKind.OBJECT, KaClassKind.COMPANION_OBJECT -> "class"
        else -> if (c is KaNamedClassSymbol && c.isData) "record" else "class"
    }

    fun kindOf(c: KaClassSymbol): String = when (c.classKind) {
        KaClassKind.INTERFACE -> "interface"; KaClassKind.ENUM_CLASS -> "enum"; else -> "class"
    }

    val ANY_MEMBERS = setOf("equals", "hashCode", "toString")

    fun KaSession.memberRec(m: KaDeclarationSymbol, level: Int, ownerIsAny: Boolean): LinkedHashMap<String, Any?>? {
        val exported = (m.visibility == KaSymbolVisibility.PUBLIC || m.visibility == KaSymbolVisibility.PROTECTED)
        when (m) {
            is KaNamedFunctionSymbol -> {
                val name = m.name.asString()
                if (!ownerIsAny && name in ANY_MEMBERS && m.valueParameters.size <= 1 && m.origin != KaSymbolOrigin.SOURCE) return null
                val id = ensure(m, level + 1, null) ?: return null
                val rec = symbols[id]
                return obj("name" to name, "kind" to "method", "sig" to rec?.get("sig"), "sigText" to sigText(m).take(200), "doc" to (rec?.get("doc") as? List<*>)?.firstOrNull(), "symbol" to id, "exported" to exported, "static" to (if (m.isStatic) true else null))
            }
            is KaConstructorSymbol -> {
                val id = ensure(m, level + 1, null) ?: return null
                val rec = symbols[id]
                return obj("name" to ctorName(m), "kind" to "constructor", "sig" to rec?.get("sig"), "sigText" to (rec?.get("signature") as? String), "doc" to (rec?.get("doc") as? List<*>)?.firstOrNull(), "symbol" to id, "exported" to exported)
            }
            is KaEnumEntrySymbol -> {
                val id = ensure(m, level + 1, null) ?: return null
                val rec = symbols[id]
                return obj("name" to m.name.asString(), "kind" to "variant", "type" to typeRef(m.returnType, level), "doc" to (rec?.get("doc") as? List<*>)?.firstOrNull(), "symbol" to id, "exported" to true, "static" to true)
            }
            is KaPropertySymbol -> {
                val id = ensure(m, level + 1, null) ?: return null
                val rec = symbols[id]
                val const = (m as? KaKotlinPropertySymbol)?.isConst == true
                return obj("name" to m.name.asString(), "kind" to (if (const) "constant" else if (m.isVal && !m.hasGetter) "field" else "property"), "type" to typeRef(m.returnType, level), "doc" to (rec?.get("doc") as? List<*>)?.firstOrNull(), "symbol" to id, "exported" to exported, "static" to (if (m.isStatic || const) true else null))
            }
            is KaJavaFieldSymbol -> {
                val id = ensure(m, level + 1, null) ?: return null
                return obj("name" to m.name.asString(), "kind" to (if (m.isStatic && m.isVal) "constant" else "field"), "type" to typeRef(m.returnType, level), "symbol" to id, "exported" to exported, "static" to (if (m.isStatic) true else null))
            }
            is KaNamedClassSymbol -> {
                val id = ensure(m, level + 1, null) ?: return null
                return obj("name" to m.name.asString(), "kind" to "type", "sigText" to classSigText(m).take(200), "symbol" to id, "exported" to exported)
            }
            is KaTypeAliasSymbol -> {
                val id = ensure(m, level + 1, null) ?: return null
                return obj("name" to m.name.asString(), "kind" to "type", "type" to typeRef(m.expandedType, level), "symbol" to id, "exported" to exported)
            }
            else -> return null
        }
    }

    fun KaSession.typeInfoOf(c: KaClassSymbol, level: Int): LinkedHashMap<String, Any?> {
        val members = ArrayList<LinkedHashMap<String, Any?>>()
        val seen = HashSet<String>()
        val isAny = c.classId == ClassId.fromString("kotlin/Any") || c.classId == ClassId.fromString("java/lang/Object")
        val decls: List<KaDeclarationSymbol> = if (level <= 1) {
            (c.memberScope.declarations.toList() + c.staticMemberScope.declarations.toList())
        } else emptyList()
        var total = 0
        val sorted = decls.filter { it !is KaConstructorSymbol || level == 0 || true }
            .sortedWith(compareBy({ (it as? KaNamedSymbol)?.name?.asString() ?: "" }, { it.javaClass.simpleName }))
        for (m in sorted) {
            if (m is KaClassInitializerSymbol) continue
            if (m is KaConstructorSymbol && c.classKind != KaClassKind.CLASS) continue
            val key = ((m as? KaNamedSymbol)?.name?.asString() ?: (if (m is KaConstructorSymbol) "<init>" else "?")) + "/" + (idOf(m, null) ?: m.javaClass.simpleName)
            if (!seen.add(key)) continue
            val rec = memberRec(m, level, isAny) ?: continue
            // dedupe by (kind, name): the contract forbids duplicates
            val kn = "${rec["kind"]}:${rec["name"]}"
            if (!seen.add("kn:$kn")) continue
            total++
            if (members.size < MEMBER_CAP) members.add(rec)
        }
        val supers = c.superTypes.filter { !(it is KaClassType && (it.classId == ClassId.fromString("kotlin/Any") || it.classId == ClassId.fromString("java/lang/Object"))) }
        val ext = ArrayList<LinkedHashMap<String, Any?>>(); val impl = ArrayList<LinkedHashMap<String, Any?>>()
        for (s in supers) {
            val ss = (s as? KaClassType)?.symbol as? KaClassSymbol
            val r = typeRef(s, level)
            if (ss != null && ss.classKind == KaClassKind.INTERFACE && c.classKind != KaClassKind.INTERFACE) impl.add(r) else ext.add(r)
        }
        // exported first, then by name — the join sorts again (idempotent)
        val sortedMembers = members.sortedWith(compareBy({ if (it["exported"] == true) 0 else 1 }, { it["name"] as String }))
        return obj(
            "shape" to shapeOf(c),
            "extends" to ext.ifEmpty { null },
            "implements" to impl.ifEmpty { null },
            "typeParams" to (c as? KaNamedClassSymbol)?.typeParameters?.map { tpText(it) }?.ifEmpty { null },
            "members" to sortedMembers,
            "memberTotal" to total,
        )
    }

    /** def block + doc for a symbol: source PSI or library sources index */
    class Loc(val where: String, val path: String?, val line: Int?, val pkg: String?, val module: String?, val version: String?, val url: String?, val doc: DocInfo?, val defaults: Map<String, String>?, val modifiers: List<String>?)

    fun KaSession.locate(sym: KaSymbol, kind: String, fq: String?, receiver: String?, params: List<String>?): Loc {
        val o = originOf(sym)
        val pkg = when (sym) {
            is KaPackageSymbol -> sym.fqName.asString()
            is KaClassLikeSymbol -> sym.classId?.packageFqName?.asString()
            is KaCallableSymbol -> sym.callableId?.packageName?.asString()
            else -> null
        }
        val classId = when (sym) {
            is KaClassLikeSymbol -> sym.classId
            is KaConstructorSymbol -> ctorClassId(sym)
            is KaCallableSymbol -> sym.callableId?.classId
            else -> null
        }
        val member = when (sym) { is KaCallableSymbol -> if (sym !is KaConstructorSymbol) (sym as? KaNamedSymbol)?.name?.asString() else null; else -> null }
        val psi = sym.psi
        if (o.where == "corpus" || (psi != null && rel(psi.containingFile) != null)) {
            val file = psi?.containingFile
            val relPath = rel(file)
            val doc = file?.viewProvider?.document
            val decl = psi as? KtDeclaration
            val line = if (doc != null && psi != null) doc.getLineNumber(((psi as? KtNamedDeclaration)?.nameIdentifier ?: psi).textRange.startOffset) + 1 else null
            val kd = decl?.let { kdocOf(it) } ?: (decl as? KtParameter)?.let { p -> (p.ownerFunction as? KtDeclaration)?.let { kdocOf(it) }?.params?.get(p.name ?: "")?.let { DocInfo(listOf(it), emptyMap(), null) } }
                ?: (psi as? KtParameter)?.let { p -> p.getStrictParentOfType<KtClass>()?.let { kdocOf(it) }?.params?.get(p.name ?: "")?.let { DocInfo(listOf(it), emptyMap(), null) } }
            val defaults = (decl as? KtFunction)?.valueParameters?.filter { it.defaultValue != null }?.associate { it.name!! to it.defaultValue!!.text.replace(Regex("\\s+"), " ") }
                ?: (decl as? KtClass)?.primaryConstructor?.valueParameters?.filter { it.defaultValue != null }?.associate { it.name!! to it.defaultValue!!.text.replace(Regex("\\s+"), " ") }
            val url = if (cfg.repoUrl != null && cfg.commit != null && relPath != null && line != null) "${cfg.repoUrl.removeSuffix("/")}/blob/${cfg.commit}/$relPath#L$line" else null
            return Loc("corpus", relPath ?: "", line, pkg, o.module, null, url, kd, defaults, (decl as? KtModifierListOwner)?.let { modifiersOf(it) })
        }
        // library symbol: sources index
        var src: SrcDecl? = null
        if (fq != null) src = srcIndex.find(fq, kind, receiver, params)
        if (src == null && sym is KaCallableSymbol && sym !is KaConstructorSymbol) {
            val overridden = try { sym.allOverriddenSymbols.toList() } catch (e: Throwable) { emptyList() }
            for (ov in overridden) {
                val ofq = ov.callableId?.asSingleFqName()?.asString() ?: continue
                src = srcIndex.find(ofq, kind, receiver, params)
                if (src != null) break
            }
        }
        if (src == null) { if (o.artifact != null) bump("srcMiss:" + (o.module ?: "?")) } else bump("srcHit")
        val path = src?.path ?: run {
            // path inside the jar (class file) as a stable fallback
            val cls = classId ?: return@run null
            o.pathPrefix + cls.packageFqName.asString().replace('.', '/') + "/" + cls.relativeClassName.pathSegments().first().asString() + (if (o.where == "stdlib" && o.artifact == null) ".java" else ".class")
        } ?: (pkg?.let { o.pathPrefix + it.replace('.', '/') } ?: o.pathPrefix)
        val url = urlFor(o, sym, pkg, classId, member)
        return Loc(o.where, if (src != null) o.pathPrefix.substringBefore('/') .let { path } else path, src?.line, pkg, o.module, o.version, url, src?.doc, src?.defaults, src?.modifiers)
    }

    fun docList(d: DocInfo?): List<String>? = d?.lines?.ifEmpty { null }

    /** a (type) parameter: its own PSI when in the corpus, else the owning declaration's location + its `@param` doc */
    fun KaSession.paramLoc(p: KaSymbol): Loc {
        val own = locate(p, "param", null, null, null)
        if (own.where == "corpus" && own.path?.isNotEmpty() == true) return own
        val owner = try { p.containingDeclaration } catch (e: Throwable) { null } ?: return own
        val name = (p as? KaNamedSymbol)?.name?.asString()
        val ol = when (owner) {
            is KaNamedFunctionSymbol -> locate(owner, "fun", owner.callableId?.asSingleFqName()?.asString(), owner.receiverParameter?.let { headOf(render(it.returnType)) }, owner.valueParameters.map { (if (it.isVararg) "vararg " else "") + (headOf(render(it.returnType)) ?: "?") })
            is KaConstructorSymbol -> locate(owner, "ctor", ctorClassId(owner)?.asFqNameString(), null, owner.valueParameters.map { (if (it.isVararg) "vararg " else "") + (headOf(render(it.returnType)) ?: "?") })
            is KaClassLikeSymbol -> locate(owner, "class", owner.classId?.asFqNameString(), null, null)
            is KaCallableSymbol -> locate(owner, "fun", owner.callableId?.asSingleFqName()?.asString(), null, null)
            else -> return own
        }
        val pdoc = name?.let { ol.doc?.params?.get(it) }?.let { DocInfo(listOf(it), emptyMap(), null) }
        return Loc(ol.where, ol.path, ol.line, ol.pkg, ol.module, ol.version, ol.url, pdoc, null, null)
    }

    fun defObj(l: Loc): LinkedHashMap<String, Any?> = obj(
        "where" to l.where, "path" to (l.path ?: ""), "line" to l.line, "pkg" to l.pkg, "module" to l.module, "version" to l.version, "url" to l.url,
    )

    /** Create (once) the record of a symbol; returns its id. `level` bounds structure expansion. */
    fun KaSession.ensure(sym: KaSymbol, level: Int, localPos: (() -> String)?): String? {
        val id = idOf(sym, localPos) ?: return null
        val have = builtLevel[id]
        // first creation wins EXCEPT when a later visit allows deeper expansion
        // (a type first met as a member's type at level 2 gets its members
        // when it is later referenced directly): refill at the lower level
        if (have != null && (have <= level || level > 1)) return id
        val rec = LinkedHashMap<String, Any?>()
        symbols[id] = rec // placeholder first: recursion guard
        builtLevel[id] = level
        rec["id"] = id
        try {
            fill(sym, id, rec, level, localPos)
        } catch (e: Throwable) {
            bump("recordErrors")
            System.err.println("kintel: record $id failed: $e")
            rec["kind"] = rec["kind"] ?: "unknown"; rec["name"] = rec["name"] ?: ((sym as? KaNamedSymbol)?.name?.asString() ?: "?")
            rec["signature"] = rec["signature"] ?: (rec["name"] as String); rec["def"] = rec["def"] ?: obj("where" to "corpus", "path" to "")
        }
        return id
    }

    fun KaSession.fill(sym: KaSymbol, id: String, rec: LinkedHashMap<String, Any?>, level: Int, localPos: (() -> String)?) {
        when (sym) {
            is KaPackageSymbol -> {
                val fq = sym.fqName.asString()
                val l = locate(sym, "package", null, null, null)
                rec["kind"] = "package"; rec["name"] = fq.substringAfterLast('.'); rec["qualifiedName"] = fq
                rec["signature"] = "package $fq"
                val pf = if (l.where == "corpus") corpusPackageFile[fq] else null
                rec["def"] = defObj(Loc(l.where, if (l.where == "corpus") (pf ?: "") else l.path, if (pf != null) 1 else null, fq, l.module, l.version, l.url, null, null, null))
                rec["exported"] = true
            }
            is KaClassSymbol -> {
                val name = (sym as? KaNamedSymbol)?.name?.asString() ?: "<anonymous>"
                val fq = sym.classId?.asFqNameString()
                val l = locate(sym, "class", fq, null, null)
                rec["kind"] = kindOf(sym); rec["name"] = name; rec["qualifiedName"] = fq
                rec["signature"] = classSigText(sym)
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l)
                rec["exported"] = sym.visibility == KaSymbolVisibility.PUBLIC || sym.visibility == KaSymbolVisibility.PROTECTED
                if (level <= 1) rec["type"] = typeInfoOf(sym, level) else rec["type"] = obj("shape" to shapeOf(sym), "members" to emptyList<Any>())
            }
            is KaTypeAliasSymbol -> {
                val fq = sym.classId?.asFqNameString()
                val l = locate(sym, "typealias", fq, null, null)
                rec["kind"] = "type"; rec["name"] = sym.name.asString(); rec["qualifiedName"] = fq
                rec["signature"] = "typealias ${sym.name.asString()} = ${render(sym.expandedType)}"
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l)
                rec["exported"] = sym.visibility == KaSymbolVisibility.PUBLIC
                rec["type"] = obj("shape" to "alias", "underlying" to typeRef(sym.expandedType, level), "typeParams" to sym.typeParameters.map { tpText(it) }.ifEmpty { null }, "members" to emptyList<Any>())
            }
            is KaConstructorSymbol -> {
                val cls = ctorClassId(sym)
                val fq = cls?.asFqNameString()
                val params = sym.valueParameters.map { (if (it.isVararg) "vararg " else "") + (headOf(render(it.returnType)) ?: "?") }
                val l = locate(sym, "ctor", fq, null, params)
                val name = ctorName(sym)
                rec["kind"] = "method"; rec["name"] = name; rec["qualifiedName"] = fq?.let { "$it.<init>" }
                rec["signature"] = "constructor $name(" + sym.valueParameters.joinToString(", ") { p -> (if (p.isVararg) "vararg " else "") + p.name.asString() + ": " + render(p.returnType) + (if (p.hasDefaultValue) " = …" else "") } + ")"
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l)
                rec["exported"] = sym.visibility == KaSymbolVisibility.PUBLIC
                rec["sig"] = sigOf(sym, level, l.doc, l.defaults, "constructor", visibilityMods(sym).filter { it != "open" })
            }
            is KaSamConstructorSymbol -> {
                val cid = sym.callableId
                val fq = cid?.asSingleFqName()?.asString()
                val l = locate(sym, "class", fq, null, null)
                rec["kind"] = "function"; rec["name"] = sym.name.asString(); rec["qualifiedName"] = fq
                rec["signature"] = "fun ${sym.name.asString()}(" + sym.valueParameters.joinToString(", ") { p -> p.name.asString() + ": " + render(p.returnType) } + "): " + render(sym.returnType)
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l); rec["exported"] = true
                rec["sig"] = sigOf(sym, level, l.doc, null, "fun", emptyList())
            }
            is KaNamedFunctionSymbol -> {
                val cid = sym.callableId
                val fq = cid?.asSingleFqName()?.asString()
                val params = sym.valueParameters.map { (if (it.isVararg) "vararg " else "") + (headOf(render(it.returnType)) ?: "?") }
                val recv = sym.receiverParameter?.let { headOf(render(it.returnType)) }
                val l = locate(sym, "fun", fq, recv, params)
                val isMember = cid?.classId != null
                rec["kind"] = if (isMember || sym.isExtension) "method" else "function"
                rec["name"] = sym.name.asString(); rec["qualifiedName"] = fq
                rec["signature"] = sigText(sym)
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l)
                rec["exported"] = sym.visibility == KaSymbolVisibility.PUBLIC || sym.visibility == KaSymbolVisibility.PROTECTED
                rec["sig"] = sigOf(sym, level, l.doc, l.defaults, "fun", funMods(sym))
            }
            is KaSyntheticJavaPropertySymbol -> {
                val cid = sym.callableId
                val fq = cid?.asSingleFqName()?.asString()
                val l = locate(sym, "val", fq, null, null)
                rec["kind"] = "field"; rec["name"] = sym.name.asString(); rec["qualifiedName"] = fq
                rec["signature"] = (if (sym.isVal) "val " else "var ") + sym.name.asString() + ": " + render(sym.returnType) + " (synthetic property of ${sym.javaGetterSymbol.name.asString()}())"
                rec["def"] = defObj(l); rec["exported"] = true
                rec["declaredType"] = typeRef(sym.returnType, level)
            }
            is KaEnumEntrySymbol -> {
                val cid = sym.callableId
                val fq = cid?.asSingleFqName()?.asString()
                val l = locate(sym, "entry", fq, null, null)
                rec["kind"] = "constant"; rec["name"] = sym.name.asString(); rec["qualifiedName"] = fq
                rec["signature"] = "${cid?.classId?.shortClassName?.asString() ?: ""}.${sym.name.asString()}: ${render(sym.returnType)}"
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l); rec["exported"] = true
                rec["declaredType"] = typeRef(sym.returnType, level)
            }
            is KaJavaFieldSymbol -> {
                val cid = sym.callableId
                val fq = cid?.asSingleFqName()?.asString()
                val l = locate(sym, "val", fq, null, null)
                rec["kind"] = if (sym.isStatic && sym.isVal) "constant" else "field"; rec["name"] = sym.name.asString(); rec["qualifiedName"] = fq
                rec["signature"] = (if (sym.isStatic) "static " else "") + (if (sym.isVal) "val " else "var ") + sym.name.asString() + ": " + render(sym.returnType)
                rec["def"] = defObj(l); rec["exported"] = sym.visibility == KaSymbolVisibility.PUBLIC
                rec["declaredType"] = typeRef(sym.returnType, level)
            }
            is KaPropertySymbol -> {
                val cid = sym.callableId
                val isLocal = sym.location == KaSymbolLocation.LOCAL || cid == null
                val fq = cid?.asSingleFqName()?.asString()
                val recv = sym.receiverParameter?.let { headOf(render(it.returnType)) }
                val l = locate(sym, if (sym.isVal) "val" else "var", fq, recv, null)
                val const = (sym as? KaKotlinPropertySymbol)?.isConst == true
                val isMember = cid?.classId != null
                rec["kind"] = if (const) "constant" else if (isLocal) "variable" else if (isMember || sym.isExtension) "field" else "variable"
                rec["name"] = sym.name.asString(); rec["qualifiedName"] = if (isLocal) null else fq
                val mods = ArrayList<String>(visibilityMods(sym)); if (sym.isOverride) mods.add("override"); if (const) mods.add("const"); if ((sym as? KaKotlinPropertySymbol)?.isLateInit == true) mods.add("lateinit")
                rec["signature"] = (mods.joinToString(" ").let { if (it.isEmpty()) "" else "$it " }) + (if (sym.isVal) "val " else "var ") + (sym.receiverParameter?.let { render(it.returnType) + "." } ?: "") + sym.name.asString() + ": " + render(sym.returnType)
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l)
                rec["exported"] = sym.visibility == KaSymbolVisibility.PUBLIC || sym.visibility == KaSymbolVisibility.PROTECTED
                rec["declaredType"] = typeRef(sym.returnType, level)
            }
            is KaLocalVariableSymbol -> {
                val l = locate(sym, "val", null, null, null)
                rec["kind"] = "variable"; rec["name"] = sym.name.asString()
                rec["signature"] = (if (sym.isVal) "val " else "var ") + sym.name.asString() + ": " + render(sym.returnType)
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l); rec["exported"] = false
                rec["declaredType"] = typeRef(sym.returnType, level)
            }
            is KaValueParameterSymbol -> {
                val l = paramLoc(sym)
                rec["kind"] = "parameter"; rec["name"] = sym.name.asString()
                val psi = sym.psi as? KtParameter
                val dflt = psi?.defaultValue?.text?.replace(Regex("\\s+"), " ")
                rec["signature"] = (if (sym.isVararg) "vararg " else "") + sym.name.asString() + ": " + render(sym.returnType) + (if (dflt != null) " = $dflt" else "")
                rec["doc"] = docList(l.doc); rec["def"] = defObj(l); rec["exported"] = false
                rec["declaredType"] = typeRef(sym.returnType, level)
            }
            is KaTypeParameterSymbol -> {
                val l = paramLoc(sym)
                rec["kind"] = "type"; rec["name"] = sym.name.asString()
                rec["signature"] = "type parameter " + tpText(sym)
                rec["def"] = defObj(l); rec["exported"] = false
                rec["type"] = obj("shape" to "other", "extends" to sym.upperBounds.filter { !(it is KaClassType && it.classId == ClassId.fromString("kotlin/Any") && it.isMarkedNullable) }.map { typeRef(it, level) }.ifEmpty { null }, "members" to emptyList<Any>())
            }
            else -> {
                rec["kind"] = "unknown"; rec["name"] = (sym as? KaNamedSymbol)?.name?.asString() ?: "?"
                rec["signature"] = rec["name"] as String; rec["def"] = obj("where" to "corpus", "path" to "")
            }
        }
        if (rec["signature"] == null) rec["signature"] = rec["name"]
        if (rec["def"] == null) rec["def"] = obj("where" to "corpus", "path" to "")
    }

    /* ------------------------------ files ------------------------------- */

    fun isIdent(s: String) = s.isNotEmpty() && (s[0].isLetter() || s[0] == '_') && s.all { it.isLetterOrDigit() || it == '_' }

    fun KaSession.roleOf(r: KtSimpleNameExpression, sym: KaSymbol): String {
        val parent = r.parent
        if (r.getStrictParentOfType<KtImportDirective>() != null || r.getStrictParentOfType<KtPackageDirective>() != null) return "import"
        if (parent is KtCallExpression && parent.calleeExpression == r) return "call"
        if (parent is KtUserType) return if (sym is KaPackageSymbol) "ref" else "type"
        if (r.getStrictParentOfType<KtTypeReference>() != null && sym !is KaPackageSymbol) return "type"
        if (parent is KtConstructorCalleeExpression) return "type"
        if (sym is KaLocalVariableSymbol || sym is KaValueParameterSymbol) return "local"
        if (r is KtOperationReferenceExpression) return "call"
        if (sym is KaPropertySymbol || sym is KaJavaFieldSymbol || sym is KaEnumEntrySymbol || sym is KaSyntheticJavaPropertySymbol) return "field"
        if (sym is KaFunctionSymbol) return if (parent is KtCallableReferenceExpression) "ref" else "call"
        return "ref"
    }

    fun processFile(file: KtFile, relPath: String) {
        val doc = file.viewProvider.document ?: return
        val occ = ArrayList<LinkedHashMap<String, Any?>>()
        val encl = ArrayList<LinkedHashMap<String, Any?>>()
        val seen = HashSet<Long>()
        fun pos(off: Int): Pair<Int, Int> { val ln = doc.getLineNumber(off); return ln to (off - doc.getLineStartOffset(ln)) }
        fun localPosOf(psi: PsiElement?): (() -> String)? {
            val p = psi ?: return null
            val f = p.containingFile ?: return null
            val d = f.viewProvider.document ?: return null
            val rp = rel(f) ?: return null
            val el = (p as? KtNamedDeclaration)?.nameIdentifier ?: p
            val ln = d.getLineNumber(el.textRange.startOffset)
            return { "$rp:${ln + 1}:${el.textRange.startOffset - d.getLineStartOffset(ln)}" }
        }
        analyze(file) {
            // declarations: def occurrences + enclosing ranges
            for (d in file.collectDescendantsOfType<KtNamedDeclaration>()) {
                val nameId = d.nameIdentifier ?: continue
                if (nameId.text == "_") continue
                if (d is KtParameter && d.getStrictParentOfType<KtFunctionType>() != null) continue
                val sym = try { d.symbol } catch (e: Throwable) { bump("declSymbolErrors"); bump("declSymbolErrors:" + d.javaClass.simpleName); continue }
                val lp = localPosOf(d) ?: run { val (ln, col) = pos(nameId.textRange.startOffset); { "$relPath:${ln + 1}:$col" } }
                val id = ensure(sym, 0, lp) ?: continue
                val (ln, col) = pos(nameId.textRange.startOffset)
                val key = (ln.toLong() shl 32) or col.toLong()
                if (seen.add(key)) occ.add(obj("line" to ln, "col" to col, "len" to nameId.textLength, "sym" to id, "role" to "def"))
                if (d is KtNamedFunction || d is KtClassOrObject || d is KtSecondaryConstructor || (d is KtProperty && (d.getter != null || d.setter != null))) {
                    val s = doc.getLineNumber(d.textRange.startOffset); val e = doc.getLineNumber(d.textRange.endOffset)
                    if (e > s || d !is KtProperty) encl.add(obj("line" to s, "endLine" to e, "sym" to id))
                }
            }
            for (ctor in file.collectDescendantsOfType<KtPrimaryConstructor>()) {
                val owner = ctor.getStrictParentOfType<KtClassOrObject>() ?: continue
                val sym = try { ctor.symbol } catch (e: Throwable) { continue }
                ensure(sym, 0, null)
            }
            // references
            for (r in file.collectDescendantsOfType<KtSimpleNameExpression>()) {
                val text = r.getReferencedName()
                if (!isIdent(text)) continue
                if (text == "this" || text == "super") continue
                if (r is KtLabelReferenceExpression) continue
                if (r.getStrictParentOfType<KtStringTemplateExpression>() != null) { bump("skippedInString"); continue }
                bump("refs")
                val sym0 = try { r.mainReference.resolveToSymbol() } catch (e: Throwable) { bump("resolveErrors"); null }
                if (sym0 == null) { bump("unresolved"); continue }
                var sym: KaSymbol = sym0
                val parent = r.parent
                // supertype list / annotation entries: show the class, not its constructor
                if (sym is KaConstructorSymbol && (parent is KtConstructorCalleeExpression || r.getStrictParentOfType<KtSuperTypeListEntry>() != null || r.getStrictParentOfType<KtAnnotationEntry>() != null)) {
                    val cls = sym.containingClassId?.let { findClass(it) }
                    if (cls != null) sym = cls
                }
                if (sym is KaSamConstructorSymbol) {
                    val cls = sym.callableId?.let { findClass(ClassId(it.packageName, it.callableName)) }
                    if (cls != null) sym = cls
                }
                if (sym is KaPropertyAccessorSymbol) { sym = sym.containingDeclaration ?: continue }
                // `Foo.bar` where Foo's companion is what K2 resolves the qualifier to: show Foo
                if (sym is KaClassSymbol && sym.classKind == KaClassKind.COMPANION_OBJECT && (sym as? KaNamedSymbol)?.name?.asString() != text) {
                    val outer = try { sym.containingDeclaration } catch (e: Throwable) { null }
                    if (outer is KaClassSymbol) sym = outer
                }
                // operator references (`in` → contains, `+` → plus): only when the source text IS the name
                if (r is KtOperationReferenceExpression && (sym as? KaNamedSymbol)?.name?.asString() != text) { bump("skippedOperator"); continue }
                val lp = localPosOf(sym.psi)
                val id = ensure(sym, 0, lp) ?: run {
                    bump("unmodeled"); bump("unmodeled:" + sym.javaClass.simpleName.removePrefix("KaFir"))
                    if (System.getenv("KINTEL_DEBUG") != null && (stats["unmodeled"] ?: 0) <= 12) System.err.println("kintel: unmodeled ${sym.javaClass.simpleName} origin=${sym.origin} at $relPath:${doc.getLineNumber(r.textRange.startOffset) + 1} `${r.text}` parent=${parent.javaClass.simpleName} containing=${try { sym.containingDeclaration?.javaClass?.simpleName } catch (e: Throwable) { "err:$e" }} psi=${sym.psi?.javaClass?.simpleName}")
                    null
                } ?: continue
                bump("resolved")
                bump("origin:" + sym.origin.name)
                val nameEl = r.getReferencedNameElement()
                val (ln, col) = pos(nameEl.textRange.startOffset)
                val key = (ln.toLong() shl 32) or col.toLong()
                if (!seen.add(key)) continue
                var role = roleOf(r, sym)
                if (r.getStrictParentOfType<KtAnnotationEntry>() != null && role == "call") role = "type"
                occ.add(obj("line" to ln, "col" to col, "len" to nameEl.textLength, "sym" to id, "role" to role))
            }
        }
        occ.sortWith(compareBy({ it["line"] as Int }, { it["col"] as Int }))
        encl.sortWith(compareBy({ it["line"] as Int }, { it["endLine"] as Int }, { it["sym"] as String }))
        fileOut[relPath] = obj("path" to relPath, "occurrences" to occ, "enclosing" to encl)
    }

    fun run(outPath: String) {
        val t0 = System.currentTimeMillis()
        indexJars()
        val disposable = Disposer.newDisposable("kintel")
        val served = cfg.files.toHashSet()
        val session = buildStandaloneAnalysisAPISession(disposable, false) {
            buildKtModuleProvider {
                platform = JvmPlatforms.defaultJvmPlatform
                val sdk = buildKtSdkModule { platform = JvmPlatforms.defaultJvmPlatform; addBinaryRootsFromJdkHome(cfg.jdkHome, false); libraryName = "jdk" }
                val libs = HashMap<String, KaLibraryModule>()
                for ((coord, a) in cfg.artifacts) {
                    if (!Files.exists(a.jar)) { System.err.println("kintel: missing jar for $coord: ${a.jar}"); bump("missingJars"); continue }
                    libs[coord] = buildKtLibraryModule { platform = JvmPlatforms.defaultJvmPlatform; addBinaryRoot(a.jar); libraryName = coord }
                }
                val built = HashMap<String, KaSourceModule>()
                fun build(c: Compilation): KaSourceModule = built[c.id] ?: run {
                    val deps = c.projects.mapNotNull { pid -> cfg.compilations.firstOrNull { it.id == pid }?.let { build(it) } }
                    val friends = c.friends.mapNotNull { pid -> cfg.compilations.firstOrNull { it.id == pid }?.let { build(it) } }
                    val m = buildKtSourceModule {
                        platform = JvmPlatforms.defaultJvmPlatform
                        moduleName = c.id
                        addSourceRoots(c.sourceRoots)
                        addRegularDependency(sdk)
                        for (l in c.libs) libs[l]?.let { addRegularDependency(it) }
                        for (d in deps) addRegularDependency(d)
                        for (f in friends) { addRegularDependency(f); addFriendDependency(f) }
                    }
                    built[c.id] = m
                    addModule(m)
                    m
                }
                for (c in cfg.compilations.sortedBy { it.id }) build(c)
            }
        }
        val tSession = System.currentTimeMillis()
        try {
            indexLibrarySources(session)
            val tIndex = System.currentTimeMillis()
            val files = session.modulesWithFiles.values.flatten().filterIsInstance<KtFile>()
            for (f in files.sortedBy { rel(it) ?: "" }) rel(f)?.let { r ->
                val pkg = f.packageFqName.asString()
                corpusPackages.add(pkg)
                var p = pkg
                while (true) {
                    corpusPackageFile.putIfAbsent(p, r)
                    if (!p.contains('.')) break
                    p = p.substringBeforeLast('.')
                }
            }
            val byRel = TreeMap<String, KtFile>()
            for (f in files) { val r = rel(f) ?: continue; if (r in served) byRel.putIfAbsent(r, f) }
            for ((r, f) in byRel) {
                try { processFile(f, r) } catch (e: Throwable) { bump("fileErrors"); System.err.println("kintel: $r failed: $e") }
            }
            val tFiles = System.currentTimeMillis()
            bump("files", byRel.size)
            bump("symbols", symbols.size)
            val out = obj(
                "tool" to "kintel $KINTEL_VERSION",
                "kotlin" to (org.jetbrains.kotlin.config.KotlinCompilerVersion.VERSION),
                "jdk" to cfg.jdkVersion,
                "files" to fileOut.values.toList(),
                "symbols" to symbols,
                "stats" to stats,
            )
            val sb = StringBuilder(); jwrite(sb, out); sb.append('\n')
            File(outPath).writeText(sb.toString())
            System.err.println("kintel: session ${tSession - t0} ms, sources index ${tIndex - tSession} ms, files ${tFiles - tIndex} ms, ${byRel.size} file(s), ${symbols.size} symbol(s), stats=$stats")
        } finally {
            Disposer.dispose(disposable)
        }
    }
}

fun main(args: Array<String>) {
    if (args.size == 1 && args[0] == "-version") { println("kintel $KINTEL_VERSION"); return }
    if (args.size < 2) { System.err.println("usage: kintel <config.json> <out.json> | -version"); System.exit(2) }
    val cfg = readConfig(args[0])
    val ex = Extractor(cfg)
    var code = 0
    try { ex.run(args[1]) } catch (e: Throwable) { e.printStackTrace(); code = 1 }
    System.out.flush(); System.err.flush()
    System.exit(code)
}
