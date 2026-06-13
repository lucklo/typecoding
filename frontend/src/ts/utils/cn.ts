// SPDX-License-Identifier: AGPL-3.0-only
import { twMerge } from "tailwind-merge";
import { ClassValue, clsx } from "clsx";

export function cn(...input: ClassValue[]): string {
  return twMerge(clsx(...input));
}
