// SPDX-License-Identifier: AGPL-3.0-only
import { FunboxName } from "@monkeytype/schemas/configs";

export type FunboxForcedConfig = Record<string, string[] | boolean[]>;

export type FunboxProperty =
  | "hasCssFile"
  | "ignoresLanguage"
  | "ignoresLayout"
  | "noLetters"
  | "changesLayout"
  | "usesLayout"
  | "nospace"
  | "changesWordsVisibility"
  | "changesWordsFrequency"
  | "changesCapitalisation"
  | "conflictsWithSymmetricChars"
  | "symmetricChars"
  | "speaks"
  | "unspeakable"
  | "noInfiniteDuration"
  | "noJoiningScript"
  | `toPush:${number}`
  | "wordOrder:reverse"
  | "reverseDirection"
  | "ignoreReducedMotion";

type FunboxCSSModification = "typingTest" | "words" | "body" | "main";

export type FunboxMetadata = {
  name: FunboxName;
  alias?: string;
  description: string;
  properties?: FunboxProperty[];
  frontendForcedConfig?: FunboxForcedConfig;
  frontendFunctions?: string[];
  difficultyLevel: number;
  canGetPb: boolean;
  cssModifications?: FunboxCSSModification[];
};
