// SPDX-License-Identifier: AGPL-3.0-only
package javaintel;

import java.util.ArrayDeque;
import java.util.Deque;

/** Minimal streaming JSON writer (no dependency; keys in call order = deterministic). */
public final class Json {
  private final StringBuilder sb = new StringBuilder(1 << 16);
  /** per container: has the container already got a member? */
  private final Deque<boolean[]> stack = new ArrayDeque<>();

  private void sep() {
    boolean[] top = stack.peek();
    if (top == null) return;
    if (top[0]) sb.append(',');
    top[0] = true;
  }

  public Json beginObject() { sep(); sb.append('{'); stack.push(new boolean[1]); return this; }
  public Json endObject() { stack.pop(); sb.append('}'); return this; }
  public Json beginArray() { sep(); sb.append('['); stack.push(new boolean[1]); return this; }
  public Json endArray() { stack.pop(); sb.append(']'); return this; }

  public Json key(String k) {
    sep();
    str(k);
    sb.append(':');
    boolean[] top = stack.peek();
    if (top != null) top[0] = false; // the value that follows must not add a comma
    return this;
  }

  public Json value(String s) { sep(); if (s == null) sb.append("null"); else str(s); return this; }
  public Json value(long n) { sep(); sb.append(n); return this; }
  public Json value(boolean b) { sep(); sb.append(b); return this; }
  public Json nullValue() { sep(); sb.append("null"); return this; }

  public Json strings(String key, Iterable<String> items) {
    key(key).beginArray();
    for (String s : items) value(s);
    return endArray();
  }

  private void str(String s) {
    sb.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> sb.append("\\\"");
        case '\\' -> sb.append("\\\\");
        case '\n' -> sb.append("\\n");
        case '\r' -> sb.append("\\r");
        case '\t' -> sb.append("\\t");
        default -> {
          if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
          else sb.append(c);
        }
      }
    }
    sb.append('"');
  }

  @Override
  public String toString() { return sb.toString(); }
}
