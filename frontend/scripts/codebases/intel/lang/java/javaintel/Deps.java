// SPDX-License-Identifier: AGPL-3.0-only
package javaintel;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.TreeSet;
import java.util.stream.Stream;

/**
 * deps.sh helper: turns Maven's per-module classpath print-outs into an
 * OS-independent deps.json — one entry per module dir with sources, jar paths
 * relative to the local repository (so the same file serves macOS and Linux),
 * Maven coordinates parsed from that relative path, the matching -sources.jar
 * when Maven fetched one, and the module's source roots (src/main/java,
 * src/test/java, every generated-sources/<plugin> dir that holds .java files).
 *
 *   java -cp classes javaintel.Deps <clone> <m2 repo> <out.json>
 */
public final class Deps {
  private Deps() {}

  public static void main(String[] args) throws IOException {
    Path clone = Path.of(args[0]).toAbsolutePath().normalize();
    Path m2 = Path.of(args[1]).toAbsolutePath().normalize();
    Path out = Path.of(args[2]);
    List<Path> poms = new ArrayList<>();
    try (Stream<Path> s = Files.walk(clone)) {
      s.filter(p -> p.getFileName().toString().equals("pom.xml"))
          .filter(p -> !p.toString().contains("/.git/") && !p.toString().contains("/target/") && !p.toString().contains("/src/"))
          .forEach(poms::add);
    }
    poms.sort(null);
    Json j = new Json();
    j.beginObject().key("version").value(1).key("clone").value(clone.getFileName().toString()).key("modules").beginArray();
    for (Path pom : poms) {
      Path dir = pom.getParent();
      List<String> roots = new ArrayList<>();
      for (String r : new String[] {"src/main/java", "src/main/java-templates", "src/test/java", "src/test/java-templates"}) {
        if (Files.isDirectory(dir.resolve(r))) roots.add(rel(clone, dir.resolve(r)));
      }
      // multi-release layout (JEP 238; jsoup's src/main/java11 + src/test/java11):
      // the overlay roots are attached per compiler execution / by build-helper,
      // so they are not in the module's default source directories — but the
      // directory name is the convention, and the classes in them are served
      // files like any other.
      for (String base : new String[] {"src/main/java", "src/test/java"}) {
        for (int release = 9; release <= 25; release++) {
          Path mr = dir.resolve(base + release);
          if (Files.isDirectory(mr) && hasJava(mr)) roots.add(rel(clone, mr));
        }
      }
      for (String g : new String[] {"target/generated-sources", "target/generated-test-sources"}) {
        Path gd = dir.resolve(g);
        if (!Files.isDirectory(gd)) continue;
        try (Stream<Path> s = Files.list(gd)) {
          for (Path sub : s.sorted().toList()) {
            if (Files.isDirectory(sub) && hasJava(sub)) roots.add(rel(clone, sub));
          }
        }
      }
      if (roots.isEmpty()) continue;
      j.beginObject().key("dir").value(rel(clone, dir)).key("sourceRoots").beginArray();
      for (String r : roots) j.value(r);
      j.endArray();
      Path cpFile = dir.resolve("target/intel-classpath.txt");
      j.key("classpathFile").value(Files.exists(cpFile));
      j.key("classpath").beginArray();
      List<String> reactor = new ArrayList<>();
      if (Files.exists(cpFile)) {
        String cp = Files.readString(cpFile, StandardCharsets.UTF_8).trim();
        for (String entry : cp.split(java.io.File.pathSeparator)) {
          if (entry.isBlank()) continue;
          Path p = Path.of(entry).toAbsolutePath().normalize();
          if (!p.startsWith(m2)) {
            reactor.add(p.startsWith(clone) ? rel(clone, p) : p.toString());
            continue;
          }
          String r = m2.relativize(p).toString().replace('\\', '/');
          // <group/path>/<artifact>/<version>/<file>
          String[] parts = r.split("/");
          j.beginObject().key("jar").value(r);
          if (parts.length >= 4) {
            String version = parts[parts.length - 2];
            String artifact = parts[parts.length - 3];
            StringBuilder group = new StringBuilder();
            for (int i = 0; i < parts.length - 3; i++) {
              if (i > 0) group.append('.');
              group.append(parts[i]);
            }
            j.key("group").value(group.toString()).key("artifact").value(artifact).key("version").value(version);
            String file = parts[parts.length - 1];
            String srcName = file.endsWith(".jar") ? file.substring(0, file.length() - 4) + "-sources.jar" : null;
            if (srcName != null && Files.exists(p.resolveSibling(srcName))) {
              j.key("sources").value(r.substring(0, r.length() - file.length()) + srcName);
            }
          }
          j.endObject();
        }
      }
      j.endArray();
      j.key("reactor").beginArray();
      for (String r : new TreeSet<>(reactor)) j.value(r);
      j.endArray();
      j.endObject();
    }
    j.endArray().endObject();
    Files.createDirectories(out.toAbsolutePath().getParent());
    Files.writeString(out, j.toString() + "\n", StandardCharsets.UTF_8);
  }

  private static boolean hasJava(Path dir) throws IOException {
    try (Stream<Path> s = Files.walk(dir)) {
      return s.anyMatch(p -> p.toString().endsWith(".java"));
    }
  }

  private static String rel(Path root, Path p) {
    return root.relativize(p).toString().replace('\\', '/');
  }
}
