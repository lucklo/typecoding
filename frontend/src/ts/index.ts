// SPDX-License-Identifier: AGPL-3.0-only
// The Trusted Types "default" policy (required by the enforced CSP's
// require-trusted-types-for) is registered by an inline <head> script
// (html/trusted-types.html), not here: it has to run before page-parse sinks
// (the GA loader's script.src) and on the standalone pages that never load this
// bundle, both of which are earlier than any module body.

// register signal tracking hook before any signals are created
import "./dev/signal-tracker";

//enable solidjs-devtools
import "solid-devtools";

import "./event-handlers/global";

import { init } from "./auth-client";
import * as Logger from "./utils/logger";
import * as DB from "./db";
import "./ui";
import { Config } from "./config/store";
import { onAuthStateChanged } from "./auth";
import { enable } from "./legacy-states/glarses-mode";
import "./modals/simple-modals";
import "./controllers/route-controller";
import "./elements/no-css";
import "./legacy-states/connection";
import { addToGlobal } from "./utils/misc";
import * as Cookies from "./cookies";
import "./elements/psa";
import "./controllers/url-handler";
import { applyEngineSettings } from "./anim";
import { qs, qsa, qsr } from "./utils/dom";
import { mountComponents } from "./components/mount";
import "./ready";
import { loadFromLocalStorage } from "./config/lifecycle";

import { showModal } from "./states/modals";

// Lock Math.random
Object.defineProperty(Math, "random", {
  value: Math.random,
  writable: false,
  configurable: false,
  enumerable: true,
});

// Freeze Math object
Object.freeze(Math);

// Lock Math on window
Object.defineProperty(window, "Math", {
  value: Math,
  writable: false,
  configurable: false,
  enumerable: true,
});

applyEngineSettings();
void loadFromLocalStorage();

const accepted = Cookies.getAcceptedCookies();
if (accepted === null) {
  showModal("Cookies");
}
void init(onAuthStateChanged).then(() => {
  if (accepted !== null) {
    Cookies.activateWhatsAccepted();
  }
});

addToGlobal({
  snapshot: DB.getSnapshot,
  config: Config,
  glarsesMode: enable,
  toggleDebugLogs: Logger.toggleDebugLogs,
  qs: qs,
  qsa: qsa,
  qsr: qsr,
});

mountComponents();

// Initialize the command line controller. Its module-scope setup constructs the
// AnimatedModal and the store->show reactive bridge; without this import nothing
// reacts to showModal("Commandline") and the whole command line (footer theme
// button + Ctrl/Cmd+Shift+P) is dead. Imported AFTER mountComponents so its
// dialog host exists. (The fork conversion dropped the original import.)
void import("./commandline/commandline");
