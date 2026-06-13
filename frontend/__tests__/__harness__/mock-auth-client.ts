// SPDX-License-Identifier: AGPL-3.0-only
import { vi } from "vitest";

// Replace the better-auth wrapper in tests so importing it never constructs the
// real auth client (which pulls in env config / network). Tests that exercise
// auth override the specific exports they need.
vi.mock("../../src/ts/auth-client", () => ({}));
