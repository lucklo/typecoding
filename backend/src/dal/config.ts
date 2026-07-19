// SPDX-License-Identifier: AGPL-3.0-only
import { Collection, ObjectId, UpdateResult } from "mongodb";
import * as db from "../init/db";
import { Config, PartialConfig } from "@monkeytype/schemas/configs";

const configLegacyProperties: Record<string, ""> = {
  "config.swapEscAndTab": "",
  "config.quickTab": "",
  "config.chartStyle": "",
  "config.chartAverage10": "",
  "config.chartAverage100": "",
  "config.alwaysShowCPM": "",
  "config.resultFilters": "",
  "config.chartAccuracy": "",
  "config.liveSpeed": "",
  "config.extraTestColor": "",
  "config.savedLayout": "",
  "config.showTimerBar": "",
  "config.showDiscordDot": "",
  "config.maxConfidence": "",
  "config.capsLockBackspace": "",
  "config.showAvg": "",
  "config.enableAds": "",
  // Word-test-era keys purged from ConfigSchema when the product became
  // code-typing only. Stored user configs still carry them; every save lazily
  // $unsets them so the collection self-cleans without a migration.
  "config.punctuation": "",
  "config.numbers": "",
  "config.words": "",
  "config.time": "",
  "config.mode": "",
  "config.quoteLength": "",
  "config.language": "",
  "config.burstHeatmap": "",
  "config.difficulty": "",
  "config.repeatQuotes": "",
  "config.resultSaving": "",
  "config.blindMode": "",
  "config.alwaysShowWordsHistory": "",
  "config.minWpm": "",
  "config.minWpmCustomSpeed": "",
  "config.minAcc": "",
  "config.minAccCustom": "",
  "config.minBurst": "",
  "config.minBurstCustomSpeed": "",
  "config.britishEnglish": "",
  "config.funbox": "",
  "config.customLayoutfluid": "",
  "config.customPolyglot": "",
  "config.freedomMode": "",
  "config.strictSpace": "",
  "config.oppositeShiftMode": "",
  "config.stopOnError": "",
  "config.confidenceMode": "",
  "config.quickEnd": "",
  "config.indicateTypos": "",
  "config.compositionDisplay": "",
  "config.hideExtraLetters": "",
  "config.lazyMode": "",
  "config.layout": "",
  "config.codeUnindentOnBackspace": "",
  "config.playTimeWarning": "",
  "config.paceCaret": "",
  "config.paceCaretCustomSpeed": "",
  "config.paceCaretStyle": "",
  "config.repeatedPace": "",
  "config.timerStyle": "",
  "config.liveSpeedStyle": "",
  "config.liveAccStyle": "",
  "config.liveBurstStyle": "",
  "config.timerColor": "",
  "config.timerOpacity": "",
  "config.highlightMode": "",
  "config.typedEffect": "",
  "config.tapeMode": "",
  "config.tapeMargin": "",
  "config.smoothLineScroll": "",
  "config.showAllLines": "",
  "config.maxLineWidth": "",
  "config.fontSize": "",
  "config.keymapMode": "",
  "config.keymapLayout": "",
  "config.keymapStyle": "",
  "config.keymapLegendStyle": "",
  "config.keymapShowTopRow": "",
  "config.keymapSize": "",
  "config.flipTestColors": "",
  "config.colorfulMode": "",
  "config.showOutOfFocusWarning": "",
  "config.capsLockWarning": "",
  "config.showAverage": "",
  "config.showPb": "",
  "config.monkey": "",
  "config.monkeyPowerLevel": "",
  "config.ads": "",
};

export type DBConfig = {
  _id: ObjectId;
  uid: string;
  config: PartialConfig;
};

const getConfigCollection = (): Collection<DBConfig> =>
  db.collection<DBConfig>("configs");

export async function saveConfig(
  uid: string,
  config: Partial<Config>,
): Promise<UpdateResult> {
  const configChanges = Object.fromEntries(
    Object.entries(config).map(([key, value]) => [`config.${key}`, value]),
  );

  return await getConfigCollection().updateOne(
    { uid },
    { $set: configChanges, $unset: configLegacyProperties },
    { upsert: true },
  );
}

export async function getConfig(uid: string): Promise<DBConfig | null> {
  const config = await getConfigCollection().findOne({ uid });
  return config;
}

export async function deleteConfig(uid: string): Promise<void> {
  await getConfigCollection().deleteOne({ uid });
}

export const __testing = {
  getConfigCollection,
};
