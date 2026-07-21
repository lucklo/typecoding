// SPDX-License-Identifier: AGPL-3.0-only
import {
  bucketHistoryByYearAndDay,
  generateCurrentTestActivity,
  TestActivity,
} from "@monkeytype/schemas/users";
import { createMemo, createSignal, JSXElement, onMount, Show } from "solid-js";

import { get as getSeverConfiguration } from "../../../ape/server-configuration";
import { getSnapshot } from "../../../db";
import {
  clear as clearTestActivity,
  init as initTestActivity,
  update,
} from "../../../elements/test-activity";
import {
  fullYearCalendarFromDayCounts,
  TestActivityCalendar,
} from "../../../elements/test-activity-calendar";
import { useRefWithUtils } from "../../../hooks/useRefWithUtils";
import { getHistory } from "../../../test/code/progress";
import { getFirstDayOfTheWeek } from "../../../utils/date-and-time";
import { Fa } from "../../common/Fa";
import SlimSelect, { SlimSelectProps } from "../../ui/SlimSelect";

const firstDayOfTheWeek = getFirstDayOfTheWeek();

export function ActivityCalendar(props: {
  isAccountPage?: true;
  testActivity?: TestActivity;
}): JSXElement {
  // Refs are assigned by SolidJS via the ref attribute
  const [elementRef, element] = useRefWithUtils<HTMLElement>();

  let calendar: TestActivityCalendar | undefined;

  // Account page: the activity graph counts CODE typing, derived from the user's
  // local code-completion history (word typing never credits code activity). This
  // is the same pipeline the backend uses for public profiles, so the own-account
  // and public views render identically (login sync reconciles local↔server).
  const codeActivityByYear = createMemo(() =>
    bucketHistoryByYearAndDay(getHistory()),
  );

  /** Builds the calendar for a selector value ("current" or a year) from history. */
  const codeCalendarForYear = (
    yearString: string,
  ): TestActivityCalendar | undefined => {
    const byYear = codeActivityByYear();
    if (yearString === "current") {
      const activity = generateCurrentTestActivity(byYear);
      if (activity === undefined) return undefined;
      return new TestActivityCalendar(
        activity.testsByDays,
        new Date(activity.lastDay),
        firstDayOfTheWeek,
      );
    }
    // A specific year => full Jan–Dec calendar (the helper owns the day-of-year
    // → lastDay alignment so the day math lives next to the calendar class).
    return fullYearCalendarFromDayCounts(
      Number(yearString),
      byYear[yearString] ?? [],
      firstDayOfTheWeek,
    );
  };

  const sync = () => {
    const el = element();
    if (el === undefined) return;

    if (props.isAccountPage) {
      calendar = codeCalendarForYear("current");
      if (calendar === undefined) {
        clearTestActivity(el.native);
        return;
      }
      initTestActivity(el.native, calendar);
      return;
    }

    // Public profile: the backend already derived code activity into testActivity.
    if (props.testActivity === undefined) {
      calendar = undefined;
      clearTestActivity(el.native);
      return;
    }
    calendar = new TestActivityCalendar(
      props.testActivity.testsByDays,
      new Date(props.testActivity.lastDay),
      firstDayOfTheWeek,
    );
    initTestActivity(el.native, calendar);
    const title = el.qsr(".top .title");
    title.appendHtml(" in the last 12 months");
  };

  onMount(() => sync());

  const yearOptions = () => {
    const currentYear = new Date().getFullYear();
    const premium =
      (getSeverConfiguration()?.users.premium.enabled ?? false) &&
      (getSnapshot()?.isPremium ?? false);
    const years: SlimSelectProps["options"] = [
      {
        text: "last 12 months",
        value: "current",
      },
    ];
    // Only offer years the user actually has code activity in (no empty years).
    const present = Object.keys(codeActivityByYear())
      .map((y) => Number(y))
      .filter((y) => Number.isInteger(y))
      .sort((a, b) => b - a);
    for (const year of present) {
      // Always offer the current year; past years are a premium feature.
      if (year === currentYear || premium) {
        years.push({
          text: year.toString(),
          value: year.toString(),
        });
      }
    }
    return years;
  };

  const [selectedYear, setSelectedYear] = createSignal("current");

  return (
    <div class="testActivity" ref={elementRef}>
      <div class="heading flex items-center gap-2">
        <Fa icon="fa-calendar-alt" fixedWidth />
        <span class="text-sm">activity</span>
      </div>
      <div class="wrapper">
        <div class="top">
          <Show when={props.isAccountPage}>
            <div class="year">
              <SlimSelect
                options={yearOptions()}
                selected={selectedYear()}
                settings={{ showSearch: false }}
                onChange={setSelectedYear}
                events={{
                  afterChange: (newVal) => {
                    const cal = codeCalendarForYear(
                      (newVal[0]?.value as string) ?? "current",
                    );
                    // oxlint-disable-next-line typescript/no-non-null-assertion
                    update(element()!.native, cal);
                  },
                }}
              />
            </div>
          </Show>
          <div class="title"></div>
          <div class="legend">
            <span>less</span>
            <div data-level="0"></div>
            <div data-level="1"></div>
            <div data-level="2"></div>
            <div data-level="3"></div>
            <div data-level="4"></div>
            <span>more</span>
          </div>
        </div>
        <div class="activity"></div>
        <div class="months"></div>
        <div class="daysFull"></div>
        <div class="days"></div>
        <div class="nodata hidden">No data found.</div>
        <div class="note">Note: All activity data is using UTC time.</div>
      </div>
    </div>
  );
}
