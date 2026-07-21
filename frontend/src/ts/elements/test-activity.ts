// SPDX-License-Identifier: AGPL-3.0-only
import { fmtNum } from "../utils/code-format";
import {
  TestActivityCalendar,
  TestActivityMonth,
} from "./test-activity-calendar";

export function init(
  element: HTMLElement,
  calendar?: TestActivityCalendar,
): void {
  if (calendar === undefined) {
    clear(element);
    return;
  }
  element.classList.remove("hidden");

  updateLabels(element, calendar.firstDayOfWeek);
  update(element, calendar);
}

export function clear(element?: HTMLElement): void {
  element?.classList.add("hidden");
  element?.querySelector(".activity")?.replaceChildren();
}

export function update(
  element: HTMLElement,
  calendar?: TestActivityCalendar,
): void {
  const container = element.querySelector<HTMLElement>(".activity");

  if (container === null) {
    return;
  }

  container.innerHTML = "";

  if (calendar === undefined) {
    updateMonths(element, []);
    element.querySelector(".nodata")?.classList.remove("hidden");

    return;
  }

  const months = calendar.getMonths();
  updateMonths(element, months);
  element.querySelector(".nodata")?.classList.add("hidden");

  const title = element.querySelector(".title");
  if (title !== null) {
    title.textContent = `${fmtNum(calendar.getTotalTests())} files`;
  }

  // The day cells and the month labels share one track list (built in
  // updateMonths): a group of week columns per month with a fixed-width spacer
  // track between months. Cells flow column-first, so at each month boundary a
  // column of invisible spacer cells is inserted to occupy the spacer track.
  container.style.gridTemplateColumns = trackList(months);

  const days = calendar.getDays();
  let cursor = 0;
  const pushCells = (count: number): void => {
    for (let i = 0; i < count && cursor < days.length; i++, cursor++) {
      // oxlint-disable-next-line typescript/no-non-null-assertion
      const day = days[cursor]!;
      const elem = document.createElement("div");
      elem.setAttribute("data-level", day.level);
      if (day.label !== undefined) {
        elem.setAttribute("aria-label", day.label);
        elem.setAttribute("data-balloon-pos", "up");
      }
      container.appendChild(elem);
    }
  };
  for (let m = 0; m < months.length; m++) {
    const isLast = m === months.length - 1;
    pushCells(isLast ? days.length - cursor : (months[m]?.weeks ?? 0) * 7);
    if (!isLast) {
      for (let i = 0; i < 7; i++) {
        const spacer = document.createElement("div");
        spacer.setAttribute("data-level", "spacer");
        container.appendChild(spacer);
      }
    }
  }
}

/** One `grid-template-columns` value shared by `.activity` and `.months`. */
function trackList(months: TestActivityMonth[]): string {
  return months
    .map((month) => `repeat(${month.weeks}, 1fr)`)
    .join(" var(--month-gap) ");
}

function updateMonths(element: HTMLElement, months: TestActivityMonth[]): void {
  const monthsElement = element.querySelector<HTMLElement>(".months");

  if (monthsElement === null) {
    return;
  }

  monthsElement.style.gridTemplateColumns = trackList(months);
  monthsElement.innerHTML = months
    .map(
      (month) =>
        `<div style="grid-column: span ${month.weeks}">${month.text}</div>`,
    )
    .join("<div></div>");
}

const daysDisplay = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
function updateLabels(element: HTMLElement, firstDayOfWeek: number): void {
  const days: (string | undefined)[] = [];
  for (let i = 0; i < 7; i++) {
    days.push(
      i % 2 !== firstDayOfWeek % 2
        ? daysDisplay[(firstDayOfWeek + i) % 7]
        : undefined,
    );
  }

  const buildHtml = (maxLength?: number): string => {
    const shorten =
      maxLength !== undefined
        ? (it: string) => it.substring(0, maxLength)
        : (it: string) => it;
    return days
      .map((it) =>
        it !== undefined
          ? `<div><div class="text">${shorten(it)}</div></div>`
          : "<div></div>",
      )
      .join("");
  };

  (element.querySelector(".daysFull") as HTMLElement).innerHTML = buildHtml();
  (element.querySelector(".days") as HTMLElement).innerHTML = buildHtml(3);
}
