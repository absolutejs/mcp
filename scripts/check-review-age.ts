// Fails CI when the package's latest host commerce review is older than the
// standard interval, and warns two weeks ahead. Run on push and weekly.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { COMMERCE_REVIEW_INTERVAL_DAYS } from "../src/commerce";

const DAY_MS = 24 * 60 * 60 * 1000;
const WARN_DAYS = 14;
const dir = join(import.meta.dir, "..", "docs", "reviews");
const dates = readdirSync(dir)
  .map((name) => /^service-access-(\d{4}-\d{2}-\d{2})\.md$/.exec(name)?.[1])
  .filter((date) => date !== undefined)
  .sort();
const latest = dates.at(-1);
if (latest === undefined) {
  console.error(
    "::error::No docs/reviews/service-access-YYYY-MM-DD.md review found",
  );
  process.exit(1);
}
const dueAt =
  Date.parse(`${latest}T00:00:00Z`) + COMMERCE_REVIEW_INTERVAL_DAYS * DAY_MS;
const due = new Date(dueAt).toISOString().slice(0, 10);
const daysLeft = Math.floor((dueAt - Date.now()) / DAY_MS);
if (daysLeft < 0) {
  console.error(
    `::error::Host commerce review ${latest} is overdue since ${due}. Recheck the sources in docs/commerce-host-rules.md and add docs/reviews/service-access-<today>.md.`,
  );
  process.exit(1);
}
if (daysLeft <= WARN_DAYS)
  console.log(
    `::warning::Host commerce review ${latest} is due ${due} (${daysLeft} days).`,
  );
else console.log(`Host commerce review ${latest} is current; due ${due}.`);
