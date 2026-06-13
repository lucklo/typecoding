// SPDX-License-Identifier: AGPL-3.0-only
import { ZodIssue } from "zod";
import { isZodError } from "@monkeytype/util/zod";
import { showErrorNotification } from "../states/notifications";
import { tryCatchSync } from "@monkeytype/util/trycatch";
import { parseWithSchema as parseJsonWithSchema } from "@monkeytype/util/json";

export class LocalStorageWithSchema<T> {
  private key: string;
  private schema: Zod.Schema<T>;
  private fallback: T;
  private migrate?: (
    value: Record<string, unknown> | unknown[],
    zodIssues?: ZodIssue[],
  ) => T;
  private cache?: T;
  /** Serialized form of `cache`, kept in lockstep so `set()` can detect a no-op
   *  write with a single JSON.stringify (of the new value) instead of two. */
  private cacheSerialized?: string;

  constructor(options: {
    key: string;
    schema: Zod.Schema<T>;
    fallback: T;
    migrate?: (
      value: Record<string, unknown> | unknown[],
      zodIssues?: ZodIssue[],
    ) => T;
  }) {
    this.key = options.key;
    this.schema = options.schema;
    this.fallback = options.fallback;
    this.migrate = options.migrate;
  }

  /** Update the in-memory cache and its serialized twin together. */
  private setCache(value: T): T {
    this.cache = value;
    this.cacheSerialized = JSON.stringify(value);
    return value;
  }

  public get(): T {
    if (this.cache !== undefined) {
      return structuredClone(this.cache);
    }

    const value = window.localStorage.getItem(this.key);

    if (value === null) {
      return structuredClone(this.setCache(this.fallback));
    }

    let migrated = false;
    let { data: parsed, error } = tryCatchSync(() =>
      parseJsonWithSchema(value, this.schema, {
        fallback: this.fallback,
        migrate: (oldData, zodIssues) => {
          migrated = true;
          if (this.migrate) {
            return structuredClone(
              this.setCache(this.migrate(oldData, zodIssues)),
            );
          } else {
            return structuredClone(this.setCache(this.fallback));
          }
        },
      }),
    );

    if (error) {
      console.error(
        `LS ${this.key} Failed to parse from localStorage: ${error.message}`,
      );
      window.localStorage.setItem(this.key, JSON.stringify(this.fallback));
      return structuredClone(this.setCache(this.fallback));
    }

    this.setCache(parsed as T);
    if (migrated || parsed === this.fallback) {
      // Persist the migrated/fallback shape (cacheSerialized is now its JSON).
      window.localStorage.setItem(this.key, this.cacheSerialized as string);
    }
    return structuredClone(this.cache as T);
  }

  public set(data: T): boolean {
    try {
      const parsed = this.schema.parse(data);
      const newValue = JSON.stringify(parsed);
      if (newValue !== this.cacheSerialized) {
        window.localStorage.setItem(this.key, newValue);
        this.cache = parsed;
        this.cacheSerialized = newValue;
      }
      return true;
    } catch (e) {
      let message = "Unknown error occurred";

      if (isZodError(e)) {
        console.error(e);
        // message = e.issues
        //   .map((i) => (i.message ? i.message : JSON.stringify(i)))
        //   .join(", ");
        message = "Schema validation failed";
      } else {
        if ((e as Error).message.includes("exceeded the quota")) {
          message =
            "Local storage is full. Please clear some space and try again.";
        }
      }

      const msg = `Failed to set ${this.key} in localStorage: ${message}`;
      console.error(msg);
      showErrorNotification(msg);

      return false;
    }
  }
}
