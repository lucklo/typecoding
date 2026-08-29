// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

import { cn } from "../../../../utils/cn";

/**
 * A one-line signature from the sidecar, rendered in the editor's monospace
 * plain-code colour. Signatures are plain strings (the indexer's hover text);
 * no client-side tokenising — so no syntax colouring is faked either.
 */
export function SignatureCode(props: {
  text: string;
  class?: string;
}): JSXElement {
  return (
    <code
      class={cn(
        "block font-mono text-[0.8rem] leading-snug break-words whitespace-pre-wrap text-code-plain",
        props.class,
      )}
      data-signature
    >
      {props.text}
    </code>
  );
}
