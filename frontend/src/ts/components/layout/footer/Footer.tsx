// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show } from "solid-js";

import { getIsScreenshotting } from "../../../states/core";
import { showModal } from "../../../states/modals";
import { getFocus } from "../../../states/test";
import { FaBrandIcon } from "../../../types/font-awesome";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { XLogo } from "../../common/XLogo";
import { Keytips } from "./Keytips";
import { ThemeSwitcher } from "./ThemeSwitcher";

// A single footer link. Renders an <a> for navigation or a <button> for modal
// triggers, with identical styling so a column reads as one clean list. The
// bg/padding resets neutralize the global bare-`button` rule (buttons.scss).
function FooterLink(props: {
  text: string;
  href?: string;
  onClick?: () => void;
  newTab?: boolean;
}): JSXElement {
  const cls =
    "w-fit cursor-pointer border-0 bg-transparent p-0 text-left text-sm text-sub transition-colors duration-125 hover:bg-transparent hover:text-text focus-visible:text-text focus-visible:outline-none";
  return (
    <Show
      when={props.href !== undefined}
      fallback={
        <button type="button" class={cls} onClick={() => props.onClick?.()}>
          {props.text}
        </button>
      }
    >
      <a
        class={cls}
        href={props.href}
        target={props.newTab ? "_blank" : undefined}
        rel={props.newTab ? "noopener noreferrer" : undefined}
      >
        {props.text}
      </a>
    </Show>
  );
}

// A labelled column of footer links (JetBrains-style grouped navigation).
function FooterColumn(props: {
  heading: string;
  children: JSXElement;
}): JSXElement {
  return (
    <div class="flex flex-col gap-3">
      <h2 class="text-sm font-bold tracking-wider text-text uppercase">
        {props.heading}
      </h2>
      <nav class="flex flex-col gap-2.5">{props.children}</nav>
    </div>
  );
}

// A social icon link. Renders the given FontAwesome brand glyph, or custom
// `children` (e.g. an inline SVG for marks FA 5 doesn't ship, like the X logo).
function SocialLink(props: {
  href: string;
  label: string;
  icon?: FaBrandIcon;
  children?: JSXElement;
}): JSXElement {
  return (
    <a
      class="flex aspect-square items-center justify-center rounded p-1.5 text-lg text-text transition-colors hover:text-main focus-visible:text-main focus-visible:outline-none"
      href={props.href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={props.label}
    >
      <Show when={props.icon !== undefined} fallback={props.children}>
        <Fa icon={props.icon as FaBrandIcon} variant="brand" fixedWidth />
      </Show>
    </a>
  );
}

export function Footer(): JSXElement {
  const year = new Date().getFullYear();

  return (
    <footer
      class={cn("relative text-sm text-sub", {
        "opacity-0": getIsScreenshotting(),
      })}
    >
      <Keytips />

      {/* The whole footer (everything below the keytips) is separated from the
          editor above by a top border and is hidden in focus/typing mode so the
          trainer stays distraction-free. */}
      <div
        class="border-t border-sub/25 pt-8 transition-[opacity,visibility] duration-200"
        classList={{ "pointer-events-none invisible opacity-0": getFocus() }}
      >
        <div class="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-[2.5fr_1fr_1fr_1.3fr]">
          {/* Creator brand + credits. typecode.sh is built by radiant.sh; the
              mark swaps light/dark with the active theme via `body.darkMode`
              (see styles/footer.scss). Logo on the left, compact credits to its
              right (the Monkeytype attribution it is forked from is preserved),
              social below. */}
          <div class="col-span-2 flex flex-wrap items-center gap-x-6 gap-y-4 self-start sm:col-span-1">
            <a
              class="group flex shrink-0 items-center gap-3 text-text"
              href="https://radiant.sh"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="radiant.sh — creator of typecode.sh"
            >
              <img
                class="radiantCredit__mark radiantCredit__mark--light h-10 w-auto transition-opacity group-hover:opacity-80"
                src="/images/radiant/logo-black.png"
                alt=""
                aria-hidden="true"
                width="500"
                height="500"
              />
              <img
                class="radiantCredit__mark radiantCredit__mark--dark h-10 w-auto transition-opacity group-hover:opacity-80"
                src="/images/radiant/logo-white.png"
                alt=""
                aria-hidden="true"
                width="500"
                height="500"
              />
              <span class="text-2xl font-bold tracking-wide">radiant.sh</span>
            </a>

            <div class="flex flex-col gap-2 text-xs text-sub">
              <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span>© {year} radiant.sh</span>
                <span aria-hidden="true">·</span>
                <a
                  class="transition-colors hover:text-text"
                  href="https://github.com/monkeytypegame/monkeytype"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  powered by Monkeytype
                </a>
                <span aria-hidden="true">·</span>
                <a
                  class="transition-colors hover:text-text"
                  href="https://github.com/radiant-sh/typecode.sh"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  source
                </a>
                <span aria-hidden="true">·</span>
                <a
                  class="transition-colors hover:text-text"
                  href="https://github.com/radiant-sh/typecode.sh/blob/master/LICENSE"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  AGPL-3.0
                </a>
              </div>

              <div class="-ml-1.5 flex items-center gap-1">
                <SocialLink
                  href="https://github.com/radiant-sh/typecode.sh"
                  label="GitHub"
                  icon="fa-github"
                />
                <SocialLink
                  href="https://x.com/typecode_sh"
                  label="X (Twitter)"
                >
                  <XLogo />
                </SocialLink>
                <SocialLink
                  href="https://discord.gg/qgEqMRdsm"
                  label="Discord"
                  icon="fa-discord"
                />
              </div>
            </div>
          </div>

          <FooterColumn heading="Help">
            <FooterLink text="Contact" onClick={() => showModal("Contact")} />
            <FooterLink text="Support" onClick={() => showModal("Support")} />
            <FooterLink text="Security" href="/security-policy.html" />
          </FooterColumn>

          <FooterColumn heading="Legal">
            <FooterLink text="Terms" href="/terms-of-service.html" />
            <FooterLink text="Privacy" href="/privacy-policy.html" />
            <FooterLink text="Cookies" onClick={() => showModal("Cookies")} />
          </FooterColumn>

          <div class="flex flex-col gap-3">
            <h2 class="text-sm font-bold tracking-wider text-text uppercase">
              Theme
            </h2>
            <ThemeSwitcher />
          </div>
        </div>

        {/* About blurb — two short paragraphs framing what the trainer is and
            what it is for, pitched at the developer audience. Sits below the
            link columns, separated by a hairline rule, with relaxed leading. */}
        <div class="mt-10 mb-8 flex flex-col gap-4 border-t border-sub/25 pt-8 text-base leading-relaxed text-text/65">
          <p>
            <span class="font-bold text-main">typecode.sh</span> is a typing
            trainer for developers — and anyone learning to code. Instead of
            random words, you type real code: actual, unmodified files from over
            120 open-source projects spanning 12 languages, syntax-highlighted
            and line by line. The material ranges from a few clean lines of
            Python or Go to the dense generics and macros of Rust, TypeScript,
            and C++.
          </p>
          <p>
            Most of what makes code slow to type is exactly what word drills
            skip — symbols, punctuation, casing, and indentation. Practising the
            real braces, arrows, and operators in context, with editor-style
            highlighting, is how they stop getting in your way. Use it to learn
            the syntax of a language you&apos;re new to, get back up to speed in
            one you haven&apos;t written in a while, or warm up before you start
            coding.
          </p>
        </div>
      </div>
    </footer>
  );
}
