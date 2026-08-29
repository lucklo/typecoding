<?php
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * typecode intel — PHP source-set extractor (the language-native program of
 * intel-per-language-sources.md, PHP row).
 *
 * A PHPStan `Rule` that receives every AST node WITH its analysed `Scope`
 * (PHPStan's compiler API: precise expression types incl. phpdoc generics,
 * `@method`/`@property`, assertions) and dumps one JSON line per
 *   - occurrence  {"t":"occ","f":<repo-relative file>,"p":<byte offset of the
 *                 identifier>,"n":<byte length>,"s":<symbol id>,"r":<role>}
 *   - enclosing   {"t":"enc","f":…,"s":<symbol id>,"l":<1-based start>,"e":<1-based end>}
 *   - symbol      {"t":"sym", …IntelSymbol fields (id, kind, name, qualifiedName,
 *                 signature, doc[], def{where,path,line,pkg,module,version,url},
 *                 sig{…}, type{…}, declaredType{…}, exported)} — type refs carry
 *                 SYMBOL IDS (strings) exactly like the build-side IntelSymbol
 *   - error       {"t":"err", …}
 * to `$INTEL_DUMP`. Sources: PHPStan's reflection (BetterReflection over the
 * clone + Composer's vendor/ + the jetbrains/phpstorm-stubs snapshot bundled in
 * the phar), phpstan/phpdoc-parser (unprefixed inside the phar) for summaries,
 * `@param` descriptions and `@template`, Composer's `vendor/composer/installed.json`
 * for package origin/version/url. Everything is deterministic: no timestamps,
 * paths are relativised against `$INTEL_ROOT` (corpus), `$INTEL_ROOT/vendor/…`
 * (external → `<pkg>@<version>/<path>`) or the phar's stub dir (stdlib →
 * `phpstorm-stubs/<ext>/<file>.stub`).
 *
 * Symbol ids (SCIP-like descriptors, stable across builds):
 *   php <pkg>@<version> Ns/Class#            class-like
 *   php <pkg>@<version> Ns/Class#method().   method       …#$prop.  property
 *   …#CONST.  class constant / enum case      …#method().($param)  parameter
 *   php <pkg>@<version> Ns/function().        function
 *   php php@8.5 …                             stdlib (stubs)
 *   local:<file>#<scope>#$name                locals ($this included)
 *
 * Run: INTEL_DUMP=… INTEL_ROOT=<clone> INTEL_COMMIT=<sha> php phpstan.phar analyse
 *      -c <generated neon including intel.neon> --autoload-file IntelRule.php
 *      --no-progress --error-format=raw --memory-limit=4G
 */
declare(strict_types=1);

namespace TypecodeIntel;

use PhpParser\Node;
use PhpParser\Node\Name;
use PHPStan\Analyser\Scope;
use PHPStan\Node\InClassMethodNode;
use PHPStan\Node\InClassNode;
use PHPStan\Node\InClosureNode;
use PHPStan\Node\InFunctionNode;
use PHPStan\Node\InArrowFunctionNode;
use PHPStan\PhpDocParser\Ast\PhpDoc\PhpDocTextNode;
use PHPStan\PhpDocParser\Lexer\Lexer;
use PHPStan\PhpDocParser\Parser\ConstExprParser;
use PHPStan\PhpDocParser\Parser\PhpDocParser;
use PHPStan\PhpDocParser\Parser\TokenIterator;
use PHPStan\PhpDocParser\Parser\TypeParser;
use PHPStan\PhpDocParser\ParserConfig;
use PHPStan\Reflection\ClassReflection;
use PHPStan\Reflection\ExtendedMethodReflection;
use PHPStan\Reflection\FunctionReflection;
use PHPStan\Reflection\ReflectionProviderStaticAccessor;
use PHPStan\Rules\Rule;
use PHPStan\Type\StaticType;
use PHPStan\Type\ThisType;
use PHPStan\Type\Type;
use PHPStan\Type\TypeWithClassName;
use PHPStan\Type\VerbosityLevel;

/** @implements Rule<Node> */
final class IntelRule implements Rule
{
    private static ?Dumper $dumper = null;

    public function getNodeType(): string
    {
        return Node::class;
    }

    public function processNode(Node $node, Scope $scope): array
    {
        $d = self::$dumper ??= new Dumper();
        try {
            $d->visit($node, $scope);
        } catch (\Throwable $e) {
            $d->error($e, $node, $scope);
        }
        return [];
    }
}

final class Dumper
{
    /** how far past an attribute group a declaration line is looked for */
    private const ATTRIBUTE_SCAN_LINES = 40;

    /** @var resource */
    private $out;
    private string $root;
    private string $commit;
    private string $rootPkg;
    private string $phpVersion;
    /** @var array<string, array{name: string, version: string, url: ?string, ref: ?string}> install path (absolute, normalised) → package */
    private array $packages = [];
    /** @var list<string> longest first */
    private array $packagePaths = [];
    private string $stubDir = '';
    /** @var array<string, string> function name → stub file (from PhpStormStubsMap) */
    private array $stubFunctions = [];
    /** @var array<string, string> class name → stub file */
    private array $stubClasses = [];
    /** @var array<string, array<string, int>> stub file → name → line */
    private array $stubLines = [];
    /** @var array<string, int> symbol id → depth emitted (0 = with dependencies) */
    private array $emitted = [];
    private Lexer $lexer;
    private PhpDocParser $docParser;
    /** @var array<string, true> "file:pos" of definition occurrences (a Variable at the same spot is the same token) */
    private array $defPositions = [];
    /** @var array<string, array{text: string, symbol?: string}> */
    private array $localTypes = [];
    /** @var array<string, list<string>> normalised file → lines (declaration-line lookups only) */
    private array $srcLines = [];
    private int $records = 0;

    public function __construct()
    {
        $path = getenv('INTEL_DUMP');
        if ($path === false || $path === '') {
            throw new \RuntimeException('INTEL_DUMP not set');
        }
        $out = fopen($path, 'a');
        if ($out === false) {
            throw new \RuntimeException("cannot open $path");
        }
        $this->out = $out;
        $root = getenv('INTEL_ROOT');
        if ($root === false || $root === '') {
            throw new \RuntimeException('INTEL_ROOT not set');
        }
        $this->root = rtrim(self::normalizePath($root), '/');
        $this->commit = (string) (getenv('INTEL_COMMIT') ?: 'HEAD');
        $composer = json_decode((string) @file_get_contents($this->root . '/composer.json'), true);
        $this->rootPkg = is_array($composer) && isset($composer['name']) ? (string) $composer['name'] : basename($this->root);
        $this->phpVersion = (string) (getenv('INTEL_PHP') ?: '8.5');
        $this->loadInstalled();
        $cfg = new ParserConfig(usedAttributes: []);
        $this->lexer = new Lexer($cfg);
        $ce = new ConstExprParser($cfg);
        $this->docParser = new PhpDocParser($cfg, new TypeParser($cfg, $ce), $ce);
    }

    /* --------------------------------- setup -------------------------------- */

    private function loadInstalled(): void
    {
        $file = $this->root . '/vendor/composer/installed.json';
        $json = json_decode((string) @file_get_contents($file), true);
        if (!is_array($json)) {
            return;
        }
        $packages = $json['packages'] ?? $json;
        foreach ($packages as $p) {
            if (!is_array($p) || !isset($p['name'])) {
                continue;
            }
            $rel = (string) ($p['install-path'] ?? ('../' . $p['name']));
            $abs = self::normalizePath($this->root . '/vendor/composer/' . $rel);
            $src = $p['source'] ?? null;
            $this->packages[$abs] = [
                'name' => (string) $p['name'],
                'version' => (string) ($p['version'] ?? ''),
                'url' => is_array($src) ? (string) ($src['url'] ?? '') : null,
                'ref' => is_array($src) ? (string) ($src['reference'] ?? '') : null,
            ];
        }
        $paths = array_keys($this->packages);
        usort($paths, static fn (string $a, string $b): int => strlen($b) <=> strlen($a) ?: strcmp($a, $b));
        $this->packagePaths = $paths;
    }

    /** The phar's phpstorm-stubs dir + PhpStormStubsMap (lazy: needs the reflection provider). */
    private function loadStubs(): void
    {
        if ($this->stubDir !== '') {
            return;
        }
        try {
            $exc = ReflectionProviderStaticAccessor::getInstance()->getClass('Exception')->getFileName();
        } catch (\Throwable) {
            return;
        }
        if ($exc === null) {
            return;
        }
        $n = self::normalizePath($exc);
        $at = strpos($n, '/phpstorm-stubs/');
        if ($at === false) {
            return;
        }
        $this->stubDir = substr($n, 0, $at + 16);
        $map = (string) @file_get_contents($this->stubDir . 'PhpStormStubsMap.php');
        if ($map === '' || !preg_match('/^namespace (\S+);/m', $map, $m)) {
            return;
        }
        $class = $m[1] . '\\PhpStormStubsMap';
        if (!class_exists($class)) {
            return;
        }
        /** @var array<string, string> $fns */
        $fns = constant($class . '::FUNCTIONS');
        /** @var array<string, string> $classes */
        $classes = constant($class . '::CLASSES');
        foreach ($fns as $name => $file) {
            $this->stubFunctions[strtolower((string) $name)] = (string) $file;
        }
        foreach ($classes as $name => $file) {
            $this->stubClasses[strtolower((string) $name)] = (string) $file;
        }
    }

    /** Line of `function <name>(` in a stub file (functions have no reflection file/line). */
    private function stubFunctionLine(string $stubFile, string $name): ?int
    {
        if (!isset($this->stubLines[$stubFile])) {
            $src = (string) @file_get_contents($this->stubDir . $stubFile);
            $lines = [];
            if ($src !== '' && preg_match_all('/^\s*function\s+&?(\w+)\s*\(/mi', $src, $mm, PREG_OFFSET_CAPTURE)) {
                foreach ($mm[1] as $hit) {
                    $lines[strtolower($hit[0])] ??= substr_count($src, "\n", 0, $hit[1]) + 1;
                }
            }
            $this->stubLines[$stubFile] = $lines;
        }
        return $this->stubLines[$stubFile][strtolower($name)] ?? null;
    }

    /** Pure lexical normalisation (no realpath: symlinked clones must not leak). */
    public static function normalizePath(string $p): string
    {
        $p = str_replace('\\', '/', $p);
        $isPhar = str_starts_with($p, 'phar://');
        if ($isPhar) {
            $p = substr($p, 7);
        }
        $parts = [];
        foreach (explode('/', $p) as $seg) {
            if ($seg === '' || $seg === '.') {
                if ($seg === '' && $parts === []) {
                    $parts[] = '';
                }
                continue;
            }
            if ($seg === '..') {
                if (count($parts) > 1 || ($parts !== [] && $parts[0] !== '')) {
                    array_pop($parts);
                }
                continue;
            }
            $parts[] = $seg;
        }
        $out = implode('/', $parts);
        if ($out === '') {
            $out = '/';
        }
        return $isPhar ? 'phar://' . $out : $out;
    }

    /* -------------------------------- output -------------------------------- */

    /** @param array<string, mixed> $row */
    private function write(array $row): void
    {
        fwrite($this->out, json_encode($row, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n");
        $this->records++;
    }

    public function error(\Throwable $e, Node $node, Scope $scope): void
    {
        $this->write([
            't' => 'err',
            'f' => $this->relFile($this->fileOf($scope)),
            'line' => $node->getStartLine(),
            'node' => $node->getType(),
            'error' => get_class($e) . ': ' . $e->getMessage(),
            'at' => basename($e->getFile()) . ':' . $e->getLine(),
        ]);
    }

    private function relFile(string $abs): string
    {
        $n = self::normalizePath($abs);
        if (str_starts_with($n, $this->root . '/')) {
            return substr($n, strlen($this->root) + 1);
        }
        return $n;
    }

    /** Source lines of a file on disk (cached; `[]` when unreadable). @return list<string> */
    private function sourceLines(string $file): array
    {
        $key = self::normalizePath($file);
        if (!isset($this->srcLines[$key])) {
            $src = @file_get_contents($file);
            $this->srcLines[$key] = $src === false ? [] : explode("\n", $src);
        }
        return $this->srcLines[$key];
    }

    /**
     * An attribute group belongs to the declaration node, so php-parser — and
     * with it better-reflection and PHP's own reflection — reports `#[Attr]` as
     * the start line of an attributed class/method/property/constant. "Go to
     * definition" must land on the declaration itself, so when the reported
     * line is an attribute, scan forward for the line that declares `$name`
     * (bounded; the reported line is kept when nothing matches).
     *
     * @param 'class'|'function'|'property'|'constant' $kind
     */
    private function declarationLine(?string $file, ?int $line, string $name, string $kind): ?int
    {
        if ($file === null || $file === '' || $line === null || $line < 1 || $name === '') {
            return $line;
        }
        $lines = $this->sourceLines($file);
        $text = $lines[$line - 1] ?? null;
        if ($text === null || !str_starts_with(ltrim($text), '#[')) {
            return $line;
        }
        $q = preg_quote($name, '/');
        $re = match ($kind) {
            'function' => '/\bfunction\s*&?\s*' . $q . '\s*\(/i',
            'class' => '/\b(?:class|interface|trait|enum)\s+' . $q . '\b/i',
            'property' => '/(?<![\w$])\$' . $q . '\b/',
            'constant' => '/\b(?:const|case)\b[^;=]*(?<![\w$])' . $q . '\b/i',
        };
        $max = min(count($lines), $line + self::ATTRIBUTE_SCAN_LINES);
        for ($i = $line; $i < $max; $i++) {
            $l = ltrim($lines[$i]);
            // never match inside a docblock/comment between the attribute and the code
            if ($l === '' || $l[0] === '*' || str_starts_with($l, '//') || str_starts_with($l, '/*')) {
                continue;
            }
            if (preg_match($re, $l) === 1) {
                return $i + 1;
            }
        }
        return $line;
    }

    /**
     * The file a node's byte offsets belong to. PHPStan analyses a trait's body
     * once per USING class, inside that class's scope: `Scope::getFile()` is the
     * class file while every node position is the trait file's (guzzle
     * `Client` + `ClientTrait`). Occurrences/enclosing/locals must be keyed by
     * the trait file (vendor traits then fall outside the served set and are
     * dropped by the adapter). With several users the first analysed class
     * wins per token (deterministic: single process, `paths` order).
     */
    private function fileOf(Scope $scope): string
    {
        if ($scope->isInTrait()) {
            $f = $scope->getTraitReflection()?->getFileName();
            if ($f !== null && $f !== '') {
                return $f;
            }
        }
        return $scope->getFile();
    }

    private function occ(Scope $scope, int $pos, int $len, string $symbol, string $role): void
    {
        if ($pos < 0 || $len <= 0) {
            return;
        }
        $this->write(['t' => 'occ', 'f' => $this->relFile($this->fileOf($scope)), 'p' => $pos, 'n' => $len, 's' => $symbol, 'r' => $role]);
    }

    private function enclosing(Scope $scope, string $symbol, Node $node): void
    {
        $this->write(['t' => 'enc', 'f' => $this->relFile($this->fileOf($scope)), 's' => $symbol, 'l' => $node->getStartLine(), 'e' => $node->getEndLine()]);
    }

    /* ------------------------------ symbol ids ------------------------------ */

    /** @return array{where: string, path: string, pkg: string, module: string, version: string, url?: string, line?: int} */
    private function originOfFile(?string $file, ?int $line, string $className = '', string $function = ''): array
    {
        $this->loadStubs();
        if ($file === null || $file === '') {
            // builtin function without a reflection file: locate its stub
            if ($function !== '' && isset($this->stubFunctions[strtolower($function)])) {
                $stub = $this->stubFunctions[strtolower($function)];
                $l = $this->stubFunctionLine($stub, $function);
                return ['where' => 'stdlib', 'path' => 'phpstorm-stubs/' . $stub, 'pkg' => 'php', 'module' => 'php', 'version' => $this->phpVersion] + ($l === null ? [] : ['line' => $l]);
            }
            if ($className !== '' && isset($this->stubClasses[strtolower($className)])) {
                return ['where' => 'stdlib', 'path' => 'phpstorm-stubs/' . $this->stubClasses[strtolower($className)], 'pkg' => 'php', 'module' => 'php', 'version' => $this->phpVersion];
            }
            return ['where' => 'stdlib', 'path' => 'phpstorm-stubs', 'pkg' => 'php', 'module' => 'php', 'version' => $this->phpVersion];
        }
        $n = self::normalizePath($file);
        if (str_contains($n, '/phpstorm-stubs/')) {
            $rel = substr($n, strpos($n, '/phpstorm-stubs/') + 16);
            return ['where' => 'stdlib', 'path' => 'phpstorm-stubs/' . $rel, 'pkg' => 'php', 'module' => 'php', 'version' => $this->phpVersion] + ($line === null ? [] : ['line' => $line]);
        }
        foreach ($this->packagePaths as $pp) {
            if (str_starts_with($n, $pp . '/')) {
                $pkg = $this->packages[$pp];
                $rel = substr($n, strlen($pp) + 1);
                $out = ['where' => 'external', 'path' => $pkg['name'] . '@' . $pkg['version'] . '/' . $rel, 'pkg' => $pkg['name'], 'module' => $pkg['name'], 'version' => $pkg['version']];
                if ($line !== null) {
                    $out['line'] = $line;
                }
                $out['url'] = $this->packageUrl($pkg, $rel, $line);
                return $out;
            }
        }
        if (str_starts_with($n, $this->root . '/')) {
            $rel = substr($n, strlen($this->root) + 1);
            return ['where' => 'corpus', 'path' => $rel, 'pkg' => $this->rootPkg, 'module' => $this->rootPkg, 'version' => $this->commit] + ($line === null ? [] : ['line' => $line]);
        }
        // outside the clone (should not happen): treat as external without a package
        return ['where' => 'external', 'path' => basename($n), 'pkg' => 'unknown', 'module' => 'unknown', 'version' => ''] + ($line === null ? [] : ['line' => $line]);
    }

    /** @param array{name: string, version: string, url: ?string, ref: ?string} $pkg */
    private function packageUrl(array $pkg, string $rel, ?int $line): string
    {
        $url = (string) ($pkg['url'] ?? '');
        $ref = (string) ($pkg['ref'] ?? '');
        if ($ref !== '' && preg_match('#^(?:https://|git@)github\.com[/:]([^/]+/[^/]+?)(?:\.git)?$#', $url, $m)) {
            return 'https://github.com/' . $m[1] . '/blob/' . $ref . '/' . $rel . ($line === null ? '' : '#L' . $line);
        }
        return 'https://packagist.org/packages/' . $pkg['name'] . '#' . $pkg['version'];
    }

    private function pkgHead(array $origin): string
    {
        return 'php ' . $origin['pkg'] . '@' . $origin['version'] . ' ';
    }

    private function classId(ClassReflection $c): string
    {
        $o = $this->originOfFile($c->getFileName(), null, $c->getName());
        return $this->pkgHead($o) . str_replace('\\', '/', $c->getName()) . '#';
    }

    private function functionId(FunctionReflection $f): string
    {
        $o = $this->originOfFile($f->getFileName(), null, '', $f->getName());
        return $this->pkgHead($o) . str_replace('\\', '/', $f->getName()) . '().';
    }

    private function memberId(ClassReflection $c, string $kind, string $name): string
    {
        $base = $this->classId($c);
        return match ($kind) {
            'method' => $base . $name . '().',
            'property' => $base . '$' . $name . '.',
            default => $base . $name . '.',
        };
    }

    private function localId(Scope $scope, string $name): string
    {
        $fn = $scope->getFunction();
        $cls = $scope->getClassReflection();
        $key = ($cls !== null ? $cls->getName() : '') . '::' . ($fn !== null ? $fn->getName() : '');
        if ($scope->isInAnonymousFunction()) {
            $key .= '{}';
        }
        return 'local:' . $this->relFile($this->fileOf($scope)) . '#' . $key . '#$' . $name;
    }

    /* ------------------------------ type refs ------------------------------- */

    private static function short(string $fqn): string
    {
        $p = strrpos($fqn, '\\');
        return $p === false ? $fqn : substr($fqn, $p + 1);
    }

    private static function utf16len(string $s): int
    {
        return (int) (strlen(mb_convert_encoding($s, 'UTF-16LE', 'UTF-8')) / 2);
    }

    /**
     * PHPStan Type → {text, symbol?, parts?}: class names shortened to their
     * last segment (IDE style), each resolvable class recorded as a part with
     * UTF-16 offsets into the shortened text; the head symbol when the type is
     * (or is a static/this of) one class.
     *
     * @return array{text: string, symbol?: string, parts?: list<array{text: string, symbol: string, at: array{int, int}}>}
     */
    private function typeRef(Type $t): array
    {
        $rp = ReflectionProviderStaticAccessor::getInstance();
        // `T of Bound` reads as `T` (the bound is in typeParams)
        $t = \PHPStan\Type\TypeTraverser::map($t, static function (Type $x, callable $traverse): Type {
            if ($x instanceof \PHPStan\Type\Generic\TemplateType) {
                return new \PHPStan\Type\ObjectType($x->getName());
            }
            return $traverse($x);
        });
        $text = $t->describe(VerbosityLevel::typeOnly());
        $text = preg_replace('/\bstatic\(([^()]*(?:\([^()]*\))?[^()]*)\)/', 'static', $text) ?? $text;
        $text = preg_replace('/\$this\(([^()]*)\)/', '$this', $text) ?? $text;
        $classes = [];
        foreach ($t->getReferencedClasses() as $cn) {
            $cn = ltrim($cn, '\\');
            if ($cn === '' || isset($classes[$cn])) {
                continue;
            }
            if ($rp->hasClass($cn)) {
                $classes[$cn] = $this->classId($rp->getClass($cn));
            }
        }
        $head = null;
        if ($t instanceof TypeWithClassName) {
            $cn = $t->getClassName();
            if ($rp->hasClass($cn)) {
                $head = $this->classId($rp->getClass($cn));
            }
        }
        if ($classes === []) {
            $out = ['text' => $text];
            if ($head !== null) {
                $out['symbol'] = $head;
            }
            return $out;
        }
        $names = array_keys($classes);
        usort($names, static fn (string $a, string $b): int => strlen($b) <=> strlen($a) ?: strcmp($a, $b));
        $re = '/(?<![\w\\\\])\\\\?(' . implode('|', array_map(static fn (string $n): string => preg_quote($n, '/'), $names)) . ')(?![\w\\\\])/';
        $parts = [];
        $outText = '';
        $cursor = 0;
        $pos16 = 0;
        if (preg_match_all($re, $text, $mm, PREG_OFFSET_CAPTURE | PREG_SET_ORDER)) {
            foreach ($mm as $m) {
                [$whole, $off] = $m[0];
                $fqn = $m[1][0];
                $before = substr($text, $cursor, $off - $cursor);
                $outText .= $before;
                $pos16 += self::utf16len($before);
                $shortName = self::short($fqn);
                $len16 = self::utf16len($shortName);
                $parts[] = ['text' => $shortName, 'symbol' => $classes[$fqn], 'at' => [$pos16, $pos16 + $len16]];
                $outText .= $shortName;
                $pos16 += $len16;
                $cursor = $off + strlen($whole);
            }
        }
        $outText .= substr($text, $cursor);
        $out = ['text' => $outText];
        if ($head !== null) {
            $out['symbol'] = $head;
        }
        if (count($parts) === 1 && $parts[0]['at'][0] === 0 && $parts[0]['text'] === $outText && $parts[0]['symbol'] === $head) {
            $parts = []; // the head already names it
        }
        if ($parts !== []) {
            $out['parts'] = $parts;
        }
        return $out;
    }

    /* --------------------------------- docs --------------------------------- */

    /** @return array{lines: list<string>, params: array<string, string>, return: ?string, templates: list<string>, link: ?string} */
    private function parseDoc(?string $raw): array
    {
        $empty = ['lines' => [], 'params' => [], 'return' => null, 'templates' => [], 'link' => null];
        if ($raw === null || trim($raw) === '') {
            return $empty;
        }
        $link = null;
        if (preg_match('/@link\s+(https?:\/\/\S+)/', $raw, $lm)) {
            $link = $lm[1];
        }
        try {
            $node = $this->docParser->parse(new TokenIterator($this->lexer->tokenize($raw)));
        } catch (\Throwable) {
            $lines = self::naiveDocLines($raw);
            return ['lines' => $lines, 'params' => [], 'return' => null, 'templates' => [], 'link' => $link];
        }
        $text = [];
        foreach ($node->children as $child) {
            if ($child instanceof PhpDocTextNode) {
                $text[] = $child->text;
            }
        }
        $lines = self::cleanDocLines(implode("\n", $text));
        $params = [];
        foreach ($node->getParamTagValues() as $p) {
            $desc = self::oneLine($p->description);
            if ($desc !== '') {
                $params[$p->parameterName] = $desc;
            }
        }
        $ret = null;
        foreach ($node->getReturnTagValues() as $r) {
            $desc = self::oneLine($r->description);
            if ($desc !== '') {
                $ret = $desc;
                break;
            }
        }
        $templates = [];
        foreach ($node->getTemplateTagValues() as $t) {
            $templates[] = $t->name . ($t->bound !== null ? ' of ' . (string) $t->bound : '');
        }
        return ['lines' => $lines, 'params' => $params, 'return' => $ret, 'templates' => $templates, 'link' => $link];
    }

    private static function stripHtml(string $s): string
    {
        $s = preg_replace('#<br\s*/?>#i', "\n", $s) ?? $s;
        $s = preg_replace('#</?p>#i', "\n", $s) ?? $s;
        $s = strip_tags($s);
        return html_entity_decode($s, ENT_QUOTES | ENT_HTML5, 'UTF-8');
    }

    private static function oneLine(string $s): string
    {
        $s = self::stripHtml($s);
        $s = preg_replace('/\s+/', ' ', $s) ?? $s;
        return trim($s);
    }

    /** @return list<string> */
    private static function cleanDocLines(string $text): array
    {
        $text = self::stripHtml($text);
        $out = [];
        foreach (explode("\n", str_replace("\r", '', $text)) as $l) {
            $l = rtrim($l);
            if (preg_match('/^\s*\(PHP [^)]*\)\s*$/', $l)) {
                continue; // "(PHP 5 >= 5.5.0, PHP 7)" version banners of the stubs
            }
            $out[] = $l;
        }
        while ($out !== [] && trim($out[0]) === '') {
            array_shift($out);
        }
        while ($out !== [] && trim($out[count($out) - 1]) === '') {
            array_pop($out);
        }
        // collapse runs of blank lines
        $res = [];
        foreach ($out as $l) {
            if (trim($l) === '' && $res !== [] && trim($res[count($res) - 1]) === '') {
                continue;
            }
            $res[] = $l;
        }
        return array_slice($res, 0, 12);
    }

    /** @return list<string> */
    private static function naiveDocLines(string $raw): array
    {
        $body = preg_replace('#^/\*\*|\*/$#', '', trim($raw)) ?? $raw;
        $lines = [];
        foreach (explode("\n", $body) as $l) {
            $l = preg_replace('/^\s*\*\s?/', '', $l) ?? $l;
            if (preg_match('/^@\w/', trim($l))) {
                break;
            }
            $lines[] = rtrim($l);
        }
        return self::cleanDocLines(implode("\n", $lines));
    }

    /* ------------------------------ signatures ------------------------------ */

    /**
     * @param array{lines: list<string>, params: array<string, string>, return: ?string, templates: list<string>, link: ?string} $doc
     * @return array{sig: array<string, mixed>, text: string}
     */
    private function functionSig(ExtendedMethodReflection|FunctionReflection $fn, array $doc, ?ClassReflection $receiver): array
    {
        $variants = $fn->getVariants();
        $v = $variants[0] ?? null;
        $params = [];
        $paramTexts = [];
        if ($v !== null) {
            foreach ($v->getParameters() as $p) {
                $ref = $this->typeRef($p->getType());
                $row = ['name' => '$' . $p->getName(), 'type' => $ref];
                $def = $p->getDefaultValue();
                if ($def !== null) {
                    $row['default'] = $def->describe(VerbosityLevel::value());
                }
                if ($p->isVariadic()) {
                    $row['variadic'] = true;
                }
                if ($p->isOptional()) {
                    $row['optional'] = true;
                }
                $pdoc = $doc['params']['$' . $p->getName()] ?? null;
                if ($pdoc !== null) {
                    $row['doc'] = $pdoc;
                }
                $params[] = $row;
                $paramTexts[] = $ref['text'] . ' ' . ($p->isVariadic() ? '...' : '') . '$' . $p->getName() . (isset($row['default']) ? ' = ' . $row['default'] : '');
            }
        }
        $returns = [];
        $retText = '';
        if ($v !== null) {
            $rt = $v->getReturnType();
            $rref = $this->typeRef($rt);
            if ($rref['text'] !== 'void') {
                $r = ['type' => $rref];
                if ($doc['return'] !== null) {
                    $r['doc'] = $doc['return'];
                }
                $returns[] = $r;
            }
            $retText = $rref['text'];
        }
        $modifiers = [];
        if ($fn instanceof ExtendedMethodReflection) {
            $modifiers[] = $fn->isPrivate() ? 'private' : ($fn->isPublic() ? 'public' : 'protected');
            if ($fn->isStatic()) {
                $modifiers[] = 'static';
            }
            $abstract = $fn->isAbstract();
            if (is_bool($abstract) ? $abstract : $abstract->yes()) {
                $modifiers[] = 'abstract';
            }
            $final = $fn->isFinal();
            if (is_bool($final) ? $final : $final->yes()) {
                $modifiers[] = 'final';
            }
        }
        $sig = ['keyword' => 'function'];
        if ($modifiers !== []) {
            $sig['modifiers'] = $modifiers;
        }
        if ($receiver !== null) {
            $sig['receiver'] = ['name' => '$this', 'type' => ['text' => self::short($receiver->getName()), 'symbol' => $this->classId($receiver)]];
        }
        $templates = $doc['templates'];
        if ($templates === [] && $v !== null) {
            foreach ($v->getTemplateTypeMap()->getTypes() as $name => $bound) {
                $templates[] = (string) $name;
            }
        }
        if ($templates !== []) {
            $sig['typeParams'] = $templates;
        }
        $sig['params'] = $params;
        $sig['returns'] = $returns;
        $text = ($modifiers === [] ? '' : implode(' ', $modifiers) . ' ') . 'function ' . $fn->getName() . '(' . implode(', ', $paramTexts) . ')' . ($retText !== '' ? ': ' . $retText : '');
        return ['sig' => $sig, 'text' => $text];
    }

    /* ------------------------------ symbols --------------------------------- */

    private function docOf(ExtendedMethodReflection|FunctionReflection|ClassReflection $r): ?string
    {
        try {
            $doc = $r instanceof ClassReflection ? $r->getResolvedPhpDoc()?->getPhpDocString() : $r->getDocComment();
        } catch (\Throwable) {
            return null;
        }
        if ($r instanceof ExtendedMethodReflection && ($doc === null || preg_match('/\{?@inheritdoc\}?/i', $doc))) {
            try {
                $proto = $r->getPrototype();
                if ($proto instanceof ExtendedMethodReflection && $proto->getDeclaringClass()->getName() !== $r->getDeclaringClass()->getName()) {
                    $pd = $proto->getDocComment();
                    if ($pd !== null && $pd !== '') {
                        return $pd;
                    }
                }
            } catch (\Throwable) {
            }
        }
        return $doc;
    }

    private function stdlibUrl(string $class, string $member, string $kind, ?string $link): string
    {
        if ($link !== null) {
            $link = preg_replace('#^http://#', 'https://', $link) ?? $link;
            return preg_replace('#^https://php\.net/#', 'https://www.php.net/', $link) ?? $link;
        }
        $base = 'https://www.php.net/manual/en/';
        if ($class === '') {
            return $base . 'function.' . str_replace('_', '-', strtolower($member)) . '.php';
        }
        $c = strtolower(str_replace('\\', '-', $class));
        if ($member === '') {
            return $base . 'class.' . $c . '.php';
        }
        return $base . $c . '.' . strtolower($member) . '.php';
    }

    /** Emit a class-like symbol (depth 0 = also its members and the classes its structure names). */
    public function ensureClass(ClassReflection $c, int $depth = 0): string
    {
        $id = $this->classId($c);
        $had = $this->emitted[$id] ?? null;
        if ($had !== null && $had <= $depth) {
            return $id;
        }
        $this->emitted[$id] = $depth;
        $native = $c->getNativeReflection();
        $origin = $this->originOfFile(
            $c->getFileName(),
            $this->declarationLine($c->getFileName(), $native->getStartLine() > 0 ? $native->getStartLine() : null, self::short($c->getName()), 'class'),
            $c->getName(),
        );
        $doc = $this->parseDoc($this->docOf($c));
        if ($origin['where'] === 'stdlib') {
            $origin['url'] = $this->stdlibUrl($c->getName(), '', 'class', $doc['link']);
        }
        $shape = $c->isInterface() ? 'interface' : ($c->isTrait() ? 'trait' : ($c->isEnum() ? 'enum' : 'class'));
        $kind = $c->isInterface() ? 'interface' : ($c->isTrait() ? 'type' : ($c->isEnum() ? 'enum' : 'class'));
        $typeInfo = ['shape' => $shape];
        $deps = [];
        $extends = [];
        $implements = [];
        $parent = $c->getParentClass();
        if ($parent !== null) {
            $extends[] = ['text' => self::short($parent->getName()), 'symbol' => $this->classId($parent)];
            $deps[] = $parent;
        }
        foreach ($c->getImmediateInterfaces() as $i) {
            $row = ['text' => self::short($i->getName()), 'symbol' => $this->classId($i)];
            if ($c->isInterface()) {
                $extends[] = $row;
            } else {
                $implements[] = $row;
            }
            $deps[] = $i;
        }
        if ($c->isEnum()) {
            try {
                $bt = $c->getBackedEnumType();
                if ($bt !== null) {
                    $typeInfo['underlying'] = $this->typeRef($bt);
                }
            } catch (\Throwable) {
            }
        }
        if ($extends !== []) {
            $typeInfo['extends'] = $extends;
        }
        if ($implements !== []) {
            $typeInfo['implements'] = $implements;
        }
        $templates = $doc['templates'];
        if ($templates === []) {
            foreach ($c->getTemplateTags() as $tag) {
                $templates[] = $tag->getName() . ' of ' . $tag->getBound()->describe(VerbosityLevel::typeOnly());
            }
        }
        if ($templates !== []) {
            $typeInfo['typeParams'] = $templates;
        }
        // members: constants / cases, properties, methods, used traits (embedded)
        $members = [];
        $memberDeps = [];
        foreach ($c->getTraits() as $tr) {
            $members[] = ['name' => self::short($tr->getName()), 'kind' => 'embedded', 'type' => ['text' => self::short($tr->getName()), 'symbol' => $this->classId($tr)], 'exported' => true];
            $deps[] = $tr;
        }
        if ($c->isEnum()) {
            try {
                foreach ($c->getEnumCases() as $case) {
                    $name = $case->getName();
                    $row = ['name' => $name, 'kind' => 'variant', 'symbol' => $this->memberId($c, 'constant', $name), 'exported' => true];
                    try {
                        $bv = $case->getBackingValueType();
                        if ($bv !== null) {
                            $row['type'] = ['text' => $bv->describe(VerbosityLevel::value())];
                        }
                    } catch (\Throwable) {
                    }
                    $members[] = $row;
                    if ($depth === 0) {
                        $this->ensureEnumCase($c, $name);
                    }
                }
            } catch (\Throwable) {
            }
        }
        foreach ($native->getReflectionConstants() as $k) {
            $name = $k->getName();
            if ($c->isEnum() && $c->hasEnumCase($name)) {
                continue;
            }
            $row = ['name' => $name, 'kind' => 'constant', 'symbol' => $this->memberId($c, 'constant', $name), 'exported' => $k->isPublic()];
            try {
                $row['type'] = ['text' => $c->getConstant($name)->getValueType()->describe(VerbosityLevel::value())];
            } catch (\Throwable) {
            }
            $cdoc = $this->parseDoc($k->getDocComment() ?: null);
            if ($cdoc['lines'] !== []) {
                $row['doc'] = $cdoc['lines'][0];
            }
            $members[] = $row;
            if ($depth === 0) {
                $this->ensureClassConstant($c, $name);
            }
        }
        foreach ($native->getProperties() as $p) {
            $name = $p->getName();
            $row = ['name' => '$' . $name, 'kind' => 'field', 'symbol' => $this->memberId($c, 'property', $name), 'exported' => $p->isPublic()];
            if ($p->isStatic()) {
                $row['static'] = true;
            }
            try {
                $pr = $c->getNativeProperty($name);
                $ref = $this->typeRef($pr->getReadableType());
                $row['type'] = $ref;
                foreach ($pr->getReadableType()->getReferencedClasses() as $cn) {
                    $memberDeps[] = $cn;
                }
            } catch (\Throwable) {
            }
            $pdoc = $this->parseDoc($p->getDocComment() ?: null);
            if ($pdoc['lines'] !== []) {
                $row['doc'] = $pdoc['lines'][0];
            }
            $members[] = $row;
            if ($depth === 0) {
                $this->ensureProperty($c, $name);
            }
        }
        foreach ($native->getMethods() as $m) {
            $name = $m->getName();
            $row = ['name' => $name, 'kind' => $name === '__construct' ? 'constructor' : 'method', 'symbol' => $this->memberId($c, 'method', $name), 'exported' => $m->isPublic()];
            if ($m->isStatic()) {
                $row['static'] = true;
            }
            try {
                $mr = $c->getNativeMethod($name);
                $mdoc = $this->parseDoc($this->docOf($mr));
                $fs = $this->functionSig($mr, $mdoc, null);
                $row['sig'] = $fs['sig'];
                $row['sigText'] = $fs['text'];
                if ($mdoc['lines'] !== []) {
                    $row['doc'] = $mdoc['lines'][0];
                }
                $variant = $mr->getVariants()[0] ?? null;
                if ($variant !== null) {
                    foreach ($variant->getParameters() as $p) {
                        foreach ($p->getType()->getReferencedClasses() as $cn) {
                            $memberDeps[] = $cn;
                        }
                    }
                    foreach ($variant->getReturnType()->getReferencedClasses() as $cn) {
                        $memberDeps[] = $cn;
                    }
                }
            } catch (\Throwable) {
                $row['sigText'] = $name . '()';
            }
            $members[] = $row;
            if ($depth === 0) {
                $this->ensureMethod($c, $name, 1);
            }
        }
        usort($members, static fn (array $a, array $b): int => ((int) ($b['exported'] ?? false) - (int) ($a['exported'] ?? false)) ?: strcmp($a['name'], $b['name']));
        $total = count($members);
        $typeInfo['members'] = array_slice($members, 0, 60);
        if ($total > 60) {
            $typeInfo['memberTotal'] = $total;
        }
        $head = ($c->isAbstract() && !$c->isInterface() ? 'abstract ' : '') . ($c->isFinal() ? 'final ' : '') . $shape . ' ' . self::short($c->getName());
        $sigText = $head
            . ($extends !== [] ? ' extends ' . implode(', ', array_map(static fn (array $e): string => $e['text'], $extends)) : '')
            . ($implements !== [] ? ' implements ' . implode(', ', array_map(static fn (array $e): string => $e['text'], $implements)) : '');
        $rec = [
            't' => 'sym',
            'id' => $id,
            'kind' => $kind,
            'name' => self::short($c->getName()),
            'qualifiedName' => $c->getName(),
            'signature' => $sigText,
        ];
        if ($doc['lines'] !== []) {
            $rec['doc'] = $doc['lines'];
        }
        $rec['def'] = $origin;
        $rec['type'] = $typeInfo;
        $rec['exported'] = true;
        $this->write($rec);
        if ($depth === 0) {
            $rp = ReflectionProviderStaticAccessor::getInstance();
            foreach ($deps as $dc) {
                $this->ensureClass($dc, 1);
            }
            foreach (array_unique($memberDeps) as $cn) {
                if ($rp->hasClass($cn)) {
                    $this->ensureClass($rp->getClass($cn), 1);
                }
            }
        }
        return $id;
    }

    private function ensureMethod(ClassReflection $c, string $name, int $depth = 0): ?string
    {
        if (!$c->hasNativeMethod($name)) {
            return null;
        }
        $m = $c->getNativeMethod($name);
        $decl = $m->getDeclaringClass();
        $id = $this->memberId($decl, 'method', $m->getName());
        $had = $this->emitted[$id] ?? null;
        if ($had !== null && $had <= $depth) {
            return $id;
        }
        $this->emitted[$id] = $depth;
        $line = null;
        $file = $decl->getFileName();
        try {
            $nm = $decl->getNativeReflection()->getMethod($m->getName());
            $line = $nm->getStartLine() > 0 ? $nm->getStartLine() : null;
            $f = $nm->getFileName();
            if (is_string($f) && $f !== '') {
                $file = $f;
            }
        } catch (\Throwable) {
        }
        $line = $this->declarationLine($file, $line, $m->getName(), 'function');
        $origin = $this->originOfFile($file, $line, $decl->getName());
        $doc = $this->parseDoc($this->docOf($m));
        if ($origin['where'] === 'stdlib') {
            $origin['url'] = $this->stdlibUrl($decl->getName(), $m->getName(), 'method', $doc['link']);
        }
        $fs = $this->functionSig($m, $doc, $decl);
        $rec = [
            't' => 'sym',
            'id' => $id,
            'kind' => 'method',
            'name' => $m->getName(),
            'qualifiedName' => $decl->getName() . '::' . $m->getName(),
            'signature' => $fs['text'],
        ];
        if ($doc['lines'] !== []) {
            $rec['doc'] = $doc['lines'];
        }
        $rec['def'] = $origin;
        $rec['sig'] = $fs['sig'];
        $rec['exported'] = $m->isPublic();
        $this->write($rec);
        if ($depth === 0) {
            $this->ensureClass($decl, 1);
            $this->ensureSigClasses($m);
        }
        return $id;
    }

    private function ensureSigClasses(ExtendedMethodReflection|FunctionReflection $fn): void
    {
        $rp = ReflectionProviderStaticAccessor::getInstance();
        $v = $fn->getVariants()[0] ?? null;
        if ($v === null) {
            return;
        }
        $names = [];
        foreach ($v->getParameters() as $p) {
            foreach ($p->getType()->getReferencedClasses() as $cn) {
                $names[] = $cn;
            }
        }
        foreach ($v->getReturnType()->getReferencedClasses() as $cn) {
            $names[] = $cn;
        }
        foreach (array_unique($names) as $cn) {
            if ($rp->hasClass($cn)) {
                $this->ensureClass($rp->getClass($cn), 1);
            }
        }
    }

    private function ensureFunction(FunctionReflection $f, int $depth = 0): string
    {
        $id = $this->functionId($f);
        $had = $this->emitted[$id] ?? null;
        if ($had !== null && $had <= $depth) {
            return $id;
        }
        $this->emitted[$id] = $depth;
        $line = null;
        $file = $f->getFileName();
        if ($file !== null) {
            try {
                // corpus/vendor functions: find the declaration line in the file
                $src = (string) @file_get_contents($file);
                if ($src !== '' && preg_match('/^[ \t]*function\s+&?' . preg_quote(self::short($f->getName()), '/') . '\s*\(/mi', $src, $mm, PREG_OFFSET_CAPTURE)) {
                    $line = substr_count($src, "\n", 0, $mm[0][1]) + 1;
                }
            } catch (\Throwable) {
            }
        }
        $origin = $this->originOfFile($file, $line, '', $f->getName());
        $doc = $this->parseDoc($this->docOf($f));
        if ($origin['where'] === 'stdlib') {
            $origin['url'] = $this->stdlibUrl('', $f->getName(), 'function', $doc['link']);
        }
        $fs = $this->functionSig($f, $doc, null);
        $rec = [
            't' => 'sym',
            'id' => $id,
            'kind' => 'function',
            'name' => self::short($f->getName()),
            'qualifiedName' => $f->getName(),
            'signature' => $fs['text'],
        ];
        if ($doc['lines'] !== []) {
            $rec['doc'] = $doc['lines'];
        }
        $rec['def'] = $origin;
        $rec['sig'] = $fs['sig'];
        $rec['exported'] = true;
        $this->write($rec);
        if ($depth === 0) {
            $this->ensureSigClasses($f);
        }
        return $id;
    }

    private function ensureProperty(ClassReflection $c, string $name): ?string
    {
        if (!$c->hasNativeProperty($name)) {
            return null;
        }
        $p = $c->getNativeProperty($name);
        $decl = $p->getDeclaringClass();
        $id = $this->memberId($decl, 'property', $name);
        if (isset($this->emitted[$id])) {
            return $id;
        }
        $this->emitted[$id] = 0;
        $line = null;
        $file = $decl->getFileName();
        $docRaw = null;
        try {
            $np = $decl->getNativeReflection()->getProperty($name);
            $docRaw = $np->getDocComment() ?: null;
            $file = $np->getDeclaringClass()->getFileName() ?: $file;
            if (method_exists($np, 'getBetterReflection')) {
                $br = $np->getBetterReflection();
                $l = $br->getStartLine();
                $line = is_int($l) && $l > 0 ? $l : null;
                // PHP's ReflectionProperty::getDeclaringClass() is the class that
                // USES a trait while the start line is the trait's — take the file
                // from better-reflection's declaring class so path and line agree.
                $bf = $br->getDeclaringClass()->getFileName();
                if (is_string($bf) && $bf !== '') {
                    $file = $bf;
                }
            }
        } catch (\Throwable) {
            $line = null;
        }
        $line = $this->declarationLine($file, $line, $name, 'property');
        $origin = $this->originOfFile($file, $line, $decl->getName());
        $doc = $this->parseDoc($docRaw);
        if ($origin['where'] === 'stdlib') {
            $origin['url'] = $this->stdlibUrl($decl->getName(), '', 'class', $doc['link']);
        }
        $ref = $this->typeRef($p->getReadableType());
        $mods = [$p->isPrivate() ? 'private' : ($p->isPublic() ? 'public' : 'protected')];
        if ($p->isStatic()) {
            $mods[] = 'static';
        }
        if ($p->isReadOnly()) {
            $mods[] = 'readonly';
        }
        $rec = [
            't' => 'sym',
            'id' => $id,
            'kind' => 'field',
            'name' => $name,
            'qualifiedName' => $decl->getName() . '::$' . $name,
            'signature' => implode(' ', $mods) . ' ' . $ref['text'] . ' $' . $name,
        ];
        if ($doc['lines'] !== []) {
            $rec['doc'] = $doc['lines'];
        }
        $rec['def'] = $origin;
        $rec['declaredType'] = $ref;
        $rec['exported'] = $p->isPublic();
        $this->write($rec);
        $this->ensureClass($decl, 1);
        $rp = ReflectionProviderStaticAccessor::getInstance();
        foreach ($p->getReadableType()->getReferencedClasses() as $cn) {
            if ($rp->hasClass($cn)) {
                $this->ensureClass($rp->getClass($cn), 1);
            }
        }
        return $id;
    }

    private function ensureClassConstant(ClassReflection $c, string $name): ?string
    {
        if (!$c->hasConstant($name)) {
            return null;
        }
        $k = $c->getConstant($name);
        $decl = $k->getDeclaringClass();
        $id = $this->memberId($decl, 'constant', $name);
        if (isset($this->emitted[$id])) {
            return $id;
        }
        $this->emitted[$id] = 0;
        $value = '';
        try {
            $value = $k->getValueType()->describe(VerbosityLevel::value());
        } catch (\Throwable) {
        }
        $line = null;
        $docRaw = null;
        $file = $decl->getFileName();
        try {
            $nk = $decl->getNativeReflection()->getReflectionConstant($name);
            if ($nk !== false && $nk !== null) {
                $docRaw = $nk->getDocComment() ?: null;
                if (method_exists($nk, 'getBetterReflection')) {
                    $bk = $nk->getBetterReflection();
                    $l = $bk->getStartLine();
                    $line = is_int($l) && $l > 0 ? $l : null;
                    // constants can come from a trait (PHP 8.2+): file follows the line
                    $bf = $bk->getDeclaringClass()->getFileName();
                    if (is_string($bf) && $bf !== '') {
                        $file = $bf;
                    }
                }
            }
        } catch (\Throwable) {
        }
        $line = $this->declarationLine($file, $line, $name, 'constant');
        $origin = $this->originOfFile($file, $line, $decl->getName());
        $doc = $this->parseDoc($docRaw);
        $rec = [
            't' => 'sym',
            'id' => $id,
            'kind' => 'constant',
            'name' => $name,
            'qualifiedName' => $decl->getName() . '::' . $name,
            'signature' => 'const ' . $name . ($value !== '' ? ' = ' . $value : ''),
        ];
        if ($doc['lines'] !== []) {
            $rec['doc'] = $doc['lines'];
        }
        $rec['def'] = $origin;
        try {
            $rec['declaredType'] = $this->typeRef($k->getValueType());
        } catch (\Throwable) {
        }
        $rec['exported'] = $k->isPublic();
        $this->write($rec);
        $this->ensureClass($decl, 1);
        return $id;
    }

    private function ensureEnumCase(ClassReflection $c, string $name): ?string
    {
        $id = $this->memberId($c, 'constant', $name);
        if (isset($this->emitted[$id])) {
            return $id;
        }
        $this->emitted[$id] = 0;
        $value = '';
        try {
            $case = $c->getEnumCase($name);
            $bv = $case->getBackingValueType();
            if ($bv !== null) {
                $value = $bv->describe(VerbosityLevel::value());
            }
        } catch (\Throwable) {
        }
        $line = null;
        try {
            $nk = $c->getNativeReflection()->getReflectionConstant($name);
            if ($nk !== false && $nk !== null && method_exists($nk, 'getBetterReflection')) {
                $l = $nk->getBetterReflection()->getStartLine();
                $line = is_int($l) && $l > 0 ? $l : null;
            }
        } catch (\Throwable) {
        }
        $line = $this->declarationLine($c->getFileName(), $line, $name, 'constant');
        $origin = $this->originOfFile($c->getFileName(), $line, $c->getName());
        $rec = [
            't' => 'sym',
            'id' => $id,
            'kind' => 'constant',
            'name' => $name,
            'qualifiedName' => $c->getName() . '::' . $name,
            'signature' => 'case ' . $name . ($value !== '' ? ' = ' . $value : ''),
            'def' => $origin,
            'declaredType' => ['text' => self::short($c->getName()), 'symbol' => $this->classId($c)],
            'exported' => true,
        ];
        $this->write($rec);
        $this->ensureClass($c, 1);
        return $id;
    }

    private function ensureParam(string $fnId, string $qualified, string $name, Type $type, ?string $default, bool $variadic, ?string $doc, string $file, int $line): string
    {
        $id = $fnId . '(' . '$' . $name . ')';
        if (isset($this->emitted[$id])) {
            return $id;
        }
        $this->emitted[$id] = 0;
        $ref = $this->typeRef($type);
        $rec = [
            't' => 'sym',
            'id' => $id,
            'kind' => 'parameter',
            'name' => '$' . $name,
            'qualifiedName' => $qualified . '($' . $name . ')',
            'signature' => $ref['text'] . ' ' . ($variadic ? '...' : '') . '$' . $name . ($default !== null ? ' = ' . $default : ''),
        ];
        if ($doc !== null) {
            $rec['doc'] = [$doc];
        }
        $rec['def'] = $this->originOfFile($file, $line);
        $rec['declaredType'] = $ref;
        $this->write($rec);
        $rp = ReflectionProviderStaticAccessor::getInstance();
        foreach ($type->getReferencedClasses() as $cn) {
            if ($rp->hasClass($cn)) {
                $this->ensureClass($rp->getClass($cn), 1);
            }
        }
        return $id;
    }

    private function ensureLocal(Scope $scope, string $name, Type $type, int $line): string
    {
        $id = $this->localId($scope, $name);
        if (isset($this->emitted[$id])) {
            return $id;
        }
        $this->emitted[$id] = 0;
        $ref = $this->typeRef($type);
        // PHPStan describes `$this` as `$this(Foo\Bar)`, which `typeRef()` folds to
        // the literal `$this` (idiomatic in a fluent RETURN type). On the variable
        // itself that says nothing, so name the class it is bound to.
        if ($ref['text'] === '$this' && $type instanceof TypeWithClassName) {
            $cn = $type->getClassName();
            $rp0 = ReflectionProviderStaticAccessor::getInstance();
            $ref = ['text' => self::short($cn)];
            if ($rp0->hasClass($cn)) {
                $ref['symbol'] = $this->classId($rp0->getClass($cn));
            }
        }
        $rec = [
            't' => 'sym',
            'id' => $id,
            'kind' => 'variable',
            'name' => '$' . $name,
            'signature' => '$' . $name . ': ' . $ref['text'],
            'def' => $this->originOfFile($this->fileOf($scope), $line),
            'declaredType' => $ref,
        ];
        $this->write($rec);
        $rp = ReflectionProviderStaticAccessor::getInstance();
        foreach ($type->getReferencedClasses() as $cn) {
            if ($rp->hasClass($cn)) {
                $this->ensureClass($rp->getClass($cn), 1);
            }
        }
        return $id;
    }

    /* ------------------------------- visiting ------------------------------- */

    /** @return list<Name> class-name nodes of a type declaration (Name | Nullable | Union | Intersection) */
    private static function typeNames(?Node $t): array
    {
        if ($t === null) {
            return [];
        }
        if ($t instanceof Name) {
            return [$t];
        }
        if ($t instanceof Node\NullableType) {
            return self::typeNames($t->type);
        }
        if ($t instanceof Node\UnionType || $t instanceof Node\IntersectionType) {
            $out = [];
            foreach ($t->types as $x) {
                foreach (self::typeNames($x) as $n) {
                    $out[] = $n;
                }
            }
            return $out;
        }
        return [];
    }

    /** Byte position + length of the LAST segment of a (possibly qualified) name as written. */
    private static function lastSegment(Name $n): array
    {
        $orig = $n->getAttribute('originalName');
        $written = $orig instanceof Name ? $orig : $n;
        $last = $written->getLast();
        $end = $n->getEndFilePos();
        return [$end - strlen($last) + 1, strlen($last), $last];
    }

    private function classRef(Scope $scope, Name $name, string $role): void
    {
        $text = $name->toString();
        $lower = strtolower($text);
        if (in_array($lower, ['null', 'true', 'false', 'void', 'never', 'mixed', 'array', 'callable', 'iterable', 'object', 'int', 'float', 'string', 'bool', 'false', 'true'], true)) {
            return;
        }
        $rp = ReflectionProviderStaticAccessor::getInstance();
        if (in_array($lower, ['self', 'static', 'parent'], true)) {
            // keyword aliases of the current class: the served segment is the
            // keyword, not the class name — no occurrence (the member call /
            // constant next to it still resolves)
            return;
        }
        $fqn = $scope->resolveName($name);
        if (!$rp->hasClass($fqn)) {
            return;
        }
        [$pos, $len, $last] = self::lastSegment($name);
        if (strtolower($last) !== strtolower(self::short($fqn))) {
            return; // `use Foo\Bar as Baz; Baz $x` — the segment reads the alias
        }
        $id = $this->ensureClass($rp->getClass($fqn));
        $this->occ($scope, $pos, $len, $id, $role);
    }

    public function visit(Node $node, Scope $scope): void
    {
        $rp = ReflectionProviderStaticAccessor::getInstance();
        if ($node instanceof InClassNode) {
            $c = $node->getClassReflection();
            $orig = $node->getOriginalNode();
            $id = $this->ensureClass($c);
            if ($orig->name !== null) {
                $this->occ($scope, $orig->name->getStartFilePos(), strlen($orig->name->toString()), $id, 'def');
            }
            $this->enclosing($scope, $id, $orig);
            if ($orig instanceof Node\Stmt\Class_) {
                if ($orig->extends !== null) {
                    $this->classRef($scope, $orig->extends, 'type');
                }
                foreach ($orig->implements as $i) {
                    $this->classRef($scope, $i, 'type');
                }
            } elseif ($orig instanceof Node\Stmt\Interface_) {
                foreach ($orig->extends as $i) {
                    $this->classRef($scope, $i, 'type');
                }
            } elseif ($orig instanceof Node\Stmt\Enum_) {
                foreach ($orig->implements as $i) {
                    $this->classRef($scope, $i, 'type');
                }
            }
            return;
        }
        if ($node instanceof InClassMethodNode) {
            $m = $node->getMethodReflection();
            $orig = $node->getOriginalNode();
            $c = $m->getDeclaringClass();
            $id = $this->memberId($c, 'method', $m->getName());
            $this->ensureMethod($c, $m->getName());
            $this->occ($scope, $orig->name->getStartFilePos(), strlen($orig->name->toString()), $id, 'def');
            $this->enclosing($scope, $id, $orig);
            $this->visitParams($scope, $orig, $id, $c->getName() . '::' . $m->getName(), $m->getVariants()[0] ?? null, $this->parseDoc($this->docOf($m)));
            $this->visitReturnType($scope, $orig);
            return;
        }
        if ($node instanceof InFunctionNode) {
            $f = $node->getFunctionReflection();
            $orig = $node->getOriginalNode();
            $id = $this->ensureFunction($f);
            $this->occ($scope, $orig->name->getStartFilePos(), strlen($orig->name->toString()), $id, 'def');
            $this->enclosing($scope, $id, $orig);
            $this->visitParams($scope, $orig, $id, $f->getName(), $f->getVariants()[0] ?? null, $this->parseDoc($this->docOf($f)));
            $this->visitReturnType($scope, $orig);
            return;
        }
        if ($node instanceof InClosureNode || $node instanceof InArrowFunctionNode) {
            $orig = $node->getOriginalNode();
            $this->visitParams($scope, $orig, null, '', null, $this->parseDoc(null));
            $this->visitReturnType($scope, $orig);
            return;
        }
        if ($node instanceof Node\Stmt\Property) {
            $c = $scope->getClassReflection();
            if ($c === null) {
                return;
            }
            foreach (self::typeNames($node->type) as $n) {
                $this->classRef($scope, $n, 'type');
            }
            foreach ($node->props as $prop) {
                $name = $prop->name->toString();
                $id = $this->ensureProperty($c, $name);
                if ($id !== null) {
                    $this->occ($scope, $prop->name->getStartFilePos(), strlen($name) + 1, $id, 'def');
                    $this->defPositions[$this->relFile($this->fileOf($scope)) . ':' . $prop->name->getStartFilePos()] = true;
                }
            }
            return;
        }
        if ($node instanceof Node\Stmt\ClassConst) {
            $c = $scope->getClassReflection();
            if ($c === null) {
                return;
            }
            foreach ($node->consts as $k) {
                $name = $k->name->toString();
                $id = $this->ensureClassConstant($c, $name);
                if ($id !== null) {
                    $this->occ($scope, $k->name->getStartFilePos(), strlen($name), $id, 'def');
                }
            }
            return;
        }
        if ($node instanceof Node\Stmt\EnumCase) {
            $c = $scope->getClassReflection();
            if ($c === null) {
                return;
            }
            $name = $node->name->toString();
            $id = $this->ensureEnumCase($c, $name);
            if ($id !== null) {
                $this->occ($scope, $node->name->getStartFilePos(), strlen($name), $id, 'def');
            }
            return;
        }
        if ($node instanceof Node\Stmt\TraitUse) {
            foreach ($node->traits as $t) {
                $this->classRef($scope, $t, 'type');
            }
            return;
        }
        if ($node instanceof Node\Stmt\Use_ || $node instanceof Node\Stmt\GroupUse) {
            $prefix = $node instanceof Node\Stmt\GroupUse ? $node->prefix->toString() . '\\' : '';
            foreach ($node->uses as $use) {
                $type = $use->type !== Node\Stmt\Use_::TYPE_UNKNOWN ? $use->type : $node->type;
                $fqn = $prefix . $use->name->toString();
                $last = $use->name->getLast();
                $len = strlen($last);
                $pos = $use->name->getStartFilePos() + strlen($use->name->toString()) - $len;
                if ($type === Node\Stmt\Use_::TYPE_FUNCTION) {
                    if ($rp->hasFunction(new Name\FullyQualified($fqn), null)) {
                        $id = $this->ensureFunction($rp->getFunction(new Name\FullyQualified($fqn), null));
                        $this->occ($scope, $pos, $len, $id, 'import');
                    }
                } elseif ($type === Node\Stmt\Use_::TYPE_CONSTANT) {
                    // global constants have no reflection location worth serving
                } elseif ($rp->hasClass($fqn)) {
                    $id = $this->ensureClass($rp->getClass($fqn));
                    $this->occ($scope, $pos, $len, $id, 'import');
                }
            }
            return;
        }
        if ($node instanceof Node\Expr\Instanceof_) {
            if ($node->class instanceof Name) {
                $this->classRef($scope, $node->class, 'type');
            }
            return;
        }
        if ($node instanceof Node\Expr\New_) {
            if ($node->class instanceof Name) {
                $this->classRef($scope, $node->class, 'type');
            }
            return;
        }
        if ($node instanceof Node\Attribute) {
            $this->classRef($scope, $node->name, 'type');
            return;
        }
        if ($node instanceof Node\Expr\StaticCall) {
            if ($node->class instanceof Name) {
                $this->classRef($scope, $node->class, 'ref');
                if ($node->name instanceof Node\Identifier) {
                    $cn = $scope->resolveName($node->class);
                    $lower = strtolower($node->class->toString());
                    $cr = null;
                    if (in_array($lower, ['self', 'static'], true)) {
                        $cr = $scope->getClassReflection();
                    } elseif ($lower === 'parent') {
                        $cr = $scope->getClassReflection()?->getParentClass();
                    } elseif ($rp->hasClass($cn)) {
                        $cr = $rp->getClass($cn);
                    }
                    if ($cr !== null && $cr->hasMethod($node->name->toString())) {
                        $m = $cr->getMethod($node->name->toString(), $scope);
                        $id = $this->ensureMethod($m->getDeclaringClass(), $m->getName());
                        if ($id !== null) {
                            $this->occ($scope, $node->name->getStartFilePos(), strlen($node->name->toString()), $id, 'call');
                        }
                    }
                }
            } elseif ($node->name instanceof Node\Identifier) {
                $t = $scope->getType($node->class);
                if ($t->hasMethod($node->name->toString())->yes()) {
                    $m = $t->getMethod($node->name->toString(), $scope);
                    $id = $this->ensureMethod($m->getDeclaringClass(), $m->getName());
                    if ($id !== null) {
                        $this->occ($scope, $node->name->getStartFilePos(), strlen($node->name->toString()), $id, 'call');
                    }
                }
            }
            return;
        }
        if ($node instanceof Node\Expr\MethodCall || $node instanceof Node\Expr\NullsafeMethodCall) {
            if (!$node->name instanceof Node\Identifier) {
                return;
            }
            $t = $scope->getType($node->var);
            $name = $node->name->toString();
            if ($t->hasMethod($name)->yes()) {
                $m = $t->getMethod($name, $scope);
                $id = $this->ensureMethod($m->getDeclaringClass(), $m->getName());
                if ($id !== null) {
                    $this->occ($scope, $node->name->getStartFilePos(), strlen($name), $id, 'call');
                }
            }
            return;
        }
        if ($node instanceof Node\Expr\PropertyFetch || $node instanceof Node\Expr\NullsafePropertyFetch) {
            if (!$node->name instanceof Node\Identifier) {
                return;
            }
            $t = $scope->getType($node->var);
            $name = $node->name->toString();
            if ($t->hasProperty($name)->yes()) {
                $p = $t->getProperty($name, $scope);
                $id = $this->ensureProperty($p->getDeclaringClass(), $name);
                if ($id !== null) {
                    $this->occ($scope, $node->name->getStartFilePos(), strlen($name), $id, 'field');
                }
            }
            return;
        }
        if ($node instanceof Node\Expr\StaticPropertyFetch) {
            if (!$node->name instanceof Node\VarLikeIdentifier) {
                return;
            }
            $name = $node->name->toString();
            $cr = null;
            if ($node->class instanceof Name) {
                $this->classRef($scope, $node->class, 'ref');
                $lower = strtolower($node->class->toString());
                if (in_array($lower, ['self', 'static'], true)) {
                    $cr = $scope->getClassReflection();
                } elseif ($lower === 'parent') {
                    $cr = $scope->getClassReflection()?->getParentClass();
                } else {
                    $cn = $scope->resolveName($node->class);
                    $cr = $rp->hasClass($cn) ? $rp->getClass($cn) : null;
                }
            }
            if ($cr !== null && $cr->hasProperty($name)) {
                $p = $cr->getProperty($name, $scope);
                $id = $this->ensureProperty($p->getDeclaringClass(), $name);
                if ($id !== null) {
                    $this->occ($scope, $node->name->getStartFilePos(), strlen($name) + 1, $id, 'field');
                }
            }
            return;
        }
        if ($node instanceof Node\Expr\ClassConstFetch) {
            if ($node->class instanceof Name) {
                $this->classRef($scope, $node->class, 'ref');
            }
            if (!$node->name instanceof Node\Identifier || strtolower($node->name->toString()) === 'class') {
                return;
            }
            $name = $node->name->toString();
            $cr = null;
            if ($node->class instanceof Name) {
                $lower = strtolower($node->class->toString());
                if (in_array($lower, ['self', 'static'], true)) {
                    $cr = $scope->getClassReflection();
                } elseif ($lower === 'parent') {
                    $cr = $scope->getClassReflection()?->getParentClass();
                } else {
                    $cn = $scope->resolveName($node->class);
                    $cr = $rp->hasClass($cn) ? $rp->getClass($cn) : null;
                }
            } else {
                $t = $scope->getType($node->class);
                if ($t instanceof TypeWithClassName && $rp->hasClass($t->getClassName())) {
                    $cr = $rp->getClass($t->getClassName());
                }
            }
            if ($cr === null) {
                return;
            }
            $id = null;
            if ($cr->isEnum() && $cr->hasEnumCase($name)) {
                $id = $this->ensureEnumCase($cr, $name);
            } elseif ($cr->hasConstant($name)) {
                $id = $this->ensureClassConstant($cr, $name);
            }
            if ($id !== null) {
                $this->occ($scope, $node->name->getStartFilePos(), strlen($name), $id, 'ref');
            }
            return;
        }
        if ($node instanceof Node\Expr\FuncCall) {
            if (!$node->name instanceof Name) {
                return;
            }
            if ($rp->hasFunction($node->name, $scope)) {
                $f = $rp->getFunction($node->name, $scope);
                $id = $this->ensureFunction($f);
                [$pos, $len] = self::lastSegment($node->name);
                $this->occ($scope, $pos, $len, $id, 'call');
            }
            return;
        }
        if ($node instanceof Node\Expr\Assign || $node instanceof Node\Expr\AssignRef) {
            if ($node->var instanceof Node\Expr\Variable && is_string($node->var->name) && $node->var->name !== 'this') {
                $this->localDef($scope, $node->var, $scope->getType($node->expr));
            }
            return;
        }
        if ($node instanceof Node\Stmt\Foreach_) {
            $it = $scope->getType($node->expr);
            if ($node->valueVar instanceof Node\Expr\Variable && is_string($node->valueVar->name)) {
                $this->localDef($scope, $node->valueVar, $it->getIterableValueType());
            }
            if ($node->keyVar instanceof Node\Expr\Variable && is_string($node->keyVar->name)) {
                $this->localDef($scope, $node->keyVar, $it->getIterableKeyType());
            }
            return;
        }
        if ($node instanceof Node\Stmt\Catch_) {
            foreach ($node->types as $t) {
                $this->classRef($scope, $t, 'type');
            }
            if ($node->var instanceof Node\Expr\Variable && is_string($node->var->name)) {
                $types = [];
                foreach ($node->types as $t) {
                    $types[] = new \PHPStan\Type\ObjectType($scope->resolveName($t));
                }
                $this->localDef($scope, $node->var, \PHPStan\Type\TypeCombinator::union(...$types));
            }
            return;
        }
        if ($node instanceof Node\Expr\Variable) {
            if (!is_string($node->name)) {
                return;
            }
            $key = $this->relFile($this->fileOf($scope)) . ':' . $node->getStartFilePos();
            if (isset($this->defPositions[$key])) {
                return;
            }
            $name = $node->name;
            if ($name === 'this') {
                $t = $scope->getType($node);
                $id = $this->ensureLocal($scope, 'this', $t, $node->getStartLine());
                $this->occ($scope, $node->getStartFilePos(), 5, $id, 'local');
                return;
            }
            if ($scope->hasVariableType($name)->no()) {
                return;
            }
            $t = $scope->getVariableType($name);
            $id = $this->ensureLocal($scope, $name, $t, $node->getStartLine());
            $this->occ($scope, $node->getStartFilePos(), strlen($name) + 1, $id, 'local');
            return;
        }
    }

    /** A variable written at a binding site (assignment target, foreach, catch): its type is the bound expression's. */
    private function localDef(Scope $scope, Node\Expr\Variable $var, Type $type): void
    {
        $name = $var->name;
        if (!is_string($name)) {
            return;
        }
        $key = $this->relFile($this->fileOf($scope)) . ':' . $var->getStartFilePos();
        if (isset($this->defPositions[$key])) {
            return;
        }
        $this->defPositions[$key] = true;
        $id = $this->ensureLocal($scope, $name, $type, $var->getStartLine());
        $this->occ($scope, $var->getStartFilePos(), strlen($name) + 1, $id, 'local');
    }

    /**
     * @param array{lines: list<string>, params: array<string, string>, return: ?string, templates: list<string>, link: ?string} $doc
     */
    private function visitParams(Scope $scope, Node\FunctionLike $fn, ?string $fnId, string $qualified, ?\PHPStan\Reflection\ParametersAcceptor $variant, array $doc): void
    {
        $byName = [];
        if ($variant !== null) {
            foreach ($variant->getParameters() as $p) {
                $byName[$p->getName()] = $p;
            }
        }
        $file = $this->fileOf($scope);
        foreach ($fn->getParams() as $param) {
            foreach (self::typeNames($param->type) as $n) {
                $this->classRef($scope, $n, 'type');
            }
            if (!$param->var instanceof Node\Expr\Variable || !is_string($param->var->name)) {
                continue;
            }
            $name = $param->var->name;
            $pos = $param->var->getStartFilePos();
            $this->defPositions[$this->relFile($file) . ':' . $pos] = true;
            $line = $param->getStartLine();
            if ($fnId !== null && isset($byName[$name])) {
                $p = $byName[$name];
                $default = $p->getDefaultValue()?->describe(VerbosityLevel::value());
                $id = $this->ensureParam($fnId, $qualified, $name, $p->getType(), $default, $p->isVariadic(), $doc['params']['$' . $name] ?? null, $file, $line);
                $this->occ($scope, $pos, strlen($name) + 1, $id, 'def');
            } else {
                // closure / arrow-function parameter: a local of the enclosing scope
                $t = $scope->hasVariableType($name)->no() ? new \PHPStan\Type\MixedType() : $scope->getVariableType($name);
                $id = $this->ensureLocal($scope, $name, $t, $line);
                $this->occ($scope, $pos, strlen($name) + 1, $id, 'def');
            }
        }
    }

    private function visitReturnType(Scope $scope, Node\FunctionLike $fn): void
    {
        foreach (self::typeNames($fn->getReturnType()) as $n) {
            $this->classRef($scope, $n, 'type');
        }
    }
}
