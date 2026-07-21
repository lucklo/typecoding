// SPDX-License-Identifier: AGPL-3.0-only
import { UTCDateMini } from "@date-fns/utc/date/mini";
import { safeNumber } from "@monkeytype/util/numbers";
import {
  format,
  endOfMonth,
  addDays,
  differenceInDays,
  eachMonthOfInterval,
  isSameDay,
  isBefore,
  endOfYear,
  startOfYear,
  differenceInWeeks,
  startOfMonth,
  subWeeks,
  Interval,
  toDate,
  previousDay,
  Day,
  nextDay,
} from "date-fns";

export type TestActivityDay = {
  level: string;
  label?: string;
};

export type TestActivityMonth = {
  text: string;
  weeks: number;
};

const MS_PER_DAY = 86_400_000;

/**
 * Builds a full Jan–Dec calendar for a single `year` from a day-of-year-indexed
 * count array (element 0 = Jan 1), as produced by `bucketHistoryByYearAndDay`.
 *
 * The calendar's contract is that the LAST element of `data` sits on `lastDay`,
 * and the array is indexed by day-of-year, so its last element belongs to
 * `Jan 1 + (length - 1)` days — NOT `+ length`. Using `length` shifts every day
 * one ahead and, for a year with Dec-31 activity, pushes the whole calendar into
 * the following year. Empty input pins `lastDay` to Jan 1 so `fullYear` still
 * renders the requested year rather than the previous one.
 */
export function fullYearCalendarFromDayCounts(
  year: number,
  data: (number | null | undefined)[],
  firstDayOfWeek: Day,
): TestActivityCalendar {
  const lastDay = new UTCDateMini(
    Date.UTC(year, 0, 1) + Math.max(0, data.length - 1) * MS_PER_DAY,
  );
  return new TestActivityCalendar(data, lastDay, firstDayOfWeek, true);
}

export class TestActivityCalendar implements TestActivityCalendar {
  protected data: (number | null | undefined)[];
  protected startDay: Date;
  protected endDay: Date;
  protected isFullYear: boolean;
  public firstDayOfWeek: Day;

  constructor(
    data: (number | null | undefined)[],
    lastDay: Date,
    firstDayOfWeek: Day,
    fullYear = false,
  ) {
    this.firstDayOfWeek = firstDayOfWeek;
    const local = new UTCDateMini(lastDay);
    const interval = this.getInterval(local, fullYear);

    this.startDay = interval.start as Date;
    this.endDay = interval.end as Date;
    this.data = this.buildData(data, local);
    this.isFullYear = fullYear;
  }

  protected getInterval(lastDay: Date, fullYear = false): Interval {
    const end = fullYear ? endOfYear(lastDay) : new UTCDateMini();
    let start = startOfYear(lastDay);
    if (!fullYear) {
      //show the last 52 weeks. Not using one year to avoid the graph to show 54 weeks
      start = addDays(subWeeks(end, 52), 1);
      if (!this.isFirstDayOfWeek(start)) {
        start = this.previousFirstDayOfWeek(start);
      }
    }

    return { start, end };
  }

  protected buildData(
    data: (number | null | undefined)[],
    lastDay: Date,
  ): (number | null | undefined)[] {
    //fill calendar with enough values
    const values = new Array(Math.max(0, 386 - data.length)).fill(
      undefined,
    ) as (number | null | undefined)[];
    values.push(...data);

    //discard values outside the calendar range
    const days = differenceInDays(this.endDay, this.startDay) + 1;
    const offset =
      values.length - days + differenceInDays(this.endDay, lastDay);
    return values.slice(offset);
  }

  getMonths(): TestActivityMonth[] {
    const months: Date[] = eachMonthOfInterval({
      start: this.startDay,
      end: this.endDay,
    });
    const results: TestActivityMonth[] = [];

    for (let i = 0; i < months.length; i++) {
      const month: Date = months[i] as Date;
      let start = i === 0 ? this.startDay : startOfMonth(month);
      let end = i === months.length - 1 ? this.endDay : endOfMonth(start);

      if (!this.isFirstDayOfWeek(start)) {
        start =
          i === 0
            ? this.previousFirstDayOfWeek(start)
            : this.nextFirstDayOfWeek(start);
      }
      if (!this.isLastDayOfWeek(end)) {
        end = this.nextLastDayOfWeek(end);
      }

      const weeks = differenceInWeeks(end, start, { roundingMethod: "ceil" });
      //a month can own zero weeks when its only days sit in a week credited to
      //the neighboring month — such a month gets no column group at all
      if (weeks < 1) continue;
      results.push({
        text: format(month, "MMM").toLowerCase(),
        weeks: weeks,
      });
    }
    return results;
  }

  getDays(): TestActivityDay[] {
    const result: TestActivityDay[] = [];
    const buckets = this.getBuckets();
    const getValue = (v: number | null | undefined): string => {
      if (v === undefined) return "0";
      if (v === null || v === 0) return "0";
      for (let b = 0; b < 4; b++) {
        if (v <= (buckets[b] ?? 0)) return (1 + b).toString();
      }

      return "4";
    };

    //skip weekdays in the previous month (mod keeps the count in 0..6 when the
    //week starts after sunday, e.g. monday-first locales)
    const leading = (this.startDay.getDay() - this.firstDayOfWeek + 7) % 7;
    for (let i = 0; i < leading; i++) {
      result.push({
        level: "filler",
      });
    }

    const days = differenceInDays(this.endDay, this.startDay);

    let currentDate = this.startDay;
    for (let i = 0; i <= days; i++) {
      const count = this.data[i];
      const day = format(currentDate, "EEEE dd MMM yyyy");

      result.push({
        level: getValue(count),
        label:
          count !== undefined && count !== null
            ? `${count} ${count === 1 ? "file" : "files"} on ${day}`
            : `no activity on ${day}`,
      });
      currentDate = addDays(currentDate, 1);
    }

    //add weekdays missing (same mod as above so the total stays a multiple of 7)
    const trailing = 6 - ((this.endDay.getDay() - this.firstDayOfWeek + 7) % 7);
    for (let i = 0; i < trailing; i++) {
      result.push({
        level: "filler",
      });
    }

    return result;
  }

  getTotalTests(): number {
    const days = differenceInDays(this.endDay, this.startDay);
    return (
      this.data.slice(0, days + 1).reduce((a, c) => {
        return (a ?? 0) + (c ?? 0);
      }, 0) ?? 0
    );
  }

  private getBuckets(): number[] {
    const filtered = this.data.filter((it) => it !== null && it !== undefined);
    const sorted = filtered.sort((a, b) => a - b);

    const trimmed = sorted.slice(
      Math.round(sorted.length * 0.1),
      sorted.length - Math.round(sorted.length * 0.1),
    );
    const sum = trimmed.reduce((a, c) => a + c, 0);
    const mid = sum / trimmed.length;
    return [Math.floor(mid / 2), Math.round(mid), Math.round(mid * 1.5)];
  }

  private isFirstDayOfWeek(date: Date): boolean {
    return toDate(date).getDay() === this.firstDayOfWeek;
  }
  private previousFirstDayOfWeek(date: Date): Date {
    return previousDay(date, this.firstDayOfWeek);
  }
  private nextFirstDayOfWeek(date: Date): Date {
    return nextDay(date, this.firstDayOfWeek);
  }
  private isLastDayOfWeek(date: Date): boolean {
    return toDate(date).getDay() === (this.firstDayOfWeek + 6) % 7;
  }
  private nextLastDayOfWeek(date: Date): Date {
    return nextDay(date, ((this.firstDayOfWeek + 6) % 7) as Day);
  }
}

export class ModifiableTestActivityCalendar
  extends TestActivityCalendar
  implements ModifiableTestActivityCalendar
{
  private lastDay: Date;

  constructor(data: (number | null)[], lastDay: Date, firstDayOfWeek: Day) {
    super(data, lastDay, firstDayOfWeek);
    this.lastDay = new UTCDateMini(lastDay);
  }

  increment(utcDate: Date): void {
    const date = new UTCDateMini(utcDate);
    const lastDay = new UTCDateMini(this.lastDay);
    if (isSameDay(date, lastDay)) {
      const last = this.data.length - 1;
      this.data[last] = (safeNumber(this.data[last]) ?? 0) + 1;
    } else if (isBefore(date, lastDay)) {
      throw new Error("cannot alter data in the past.");
    } else {
      const missedDays = differenceInDays(date, lastDay) - 1;
      for (let i = 0; i < missedDays; i++) {
        this.data.push(undefined);
      }
      this.data.push(1);
      //update timeframe
      const interval = this.getInterval(date);
      this.startDay = interval.start as Date;
      this.endDay = interval.end as Date;
      this.lastDay = date;
    }

    this.data = this.buildData(this.data, this.lastDay);
  }

  getFullYearCalendar(): TestActivityCalendar {
    const today = new Date();
    if (this.lastDay.getFullYear() !== new UTCDateMini(today).getFullYear()) {
      return new TestActivityCalendar([], today, this.firstDayOfWeek, true);
    } else {
      return new TestActivityCalendar(
        this.data,
        this.lastDay,
        this.firstDayOfWeek,
        true,
      );
    }
  }
}
