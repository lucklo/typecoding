// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

import { ContactModal } from "./ContactModal";
import { CookiesModal } from "./CookiesModal";
import { AddPresetModal } from "./preset/AddPresetModal";
import { EditPresetModal } from "./preset/EditPresetModal";
import { SimpleModal } from "./SimpleModal";
import { SupportModal } from "./SupportModal";

export function Modals(): JSXElement {
  return (
    <>
      <ContactModal />
      <SupportModal />
      <SimpleModal />
      <CookiesModal />
      <AddPresetModal />
      <EditPresetModal />
    </>
  );
}
