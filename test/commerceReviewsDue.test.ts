import { expect, test } from "bun:test";
import {
  COMMERCE_REVIEW_INTERVAL_DAYS,
  commerceReviewsDue,
  type CommerceReview,
} from "../src/commerce";

const base: CommerceReview = {
  actions: ["paid_access"],
  categories: ["usage_credits"],
  id: "base",
  profile: "direct-mcp",
  reviewedAt: "2026-12-09T00:00:00Z",
  sourceUrls: ["https://example.com/review"],
};

test("defaults the due date to reviewedAt plus 90 days", () => {
  expect(COMMERCE_REVIEW_INTERVAL_DAYS).toBe(90);
  const reviews = [base];
  expect(commerceReviewsDue(reviews, new Date("2027-02-01T00:00:00Z"))).toEqual(
    {
      dueSoon: [],
      overdue: [],
    },
  );
  expect(
    commerceReviewsDue(reviews, new Date("2027-02-25T00:00:00Z")).dueSoon,
  ).toEqual([{ dueAt: "2027-03-09T00:00:00.000Z", id: "base" }]);
  expect(
    commerceReviewsDue(reviews, new Date("2027-03-09T00:00:00Z")).overdue,
  ).toEqual([{ dueAt: "2027-03-09T00:00:00.000Z", id: "base" }]);
});

test("honors explicit reminders, skips revoked reviews and flags bad dates", () => {
  const now = new Date("2026-12-09T00:00:00Z");
  const result = commerceReviewsDue(
    [
      { ...base, id: "explicit", reviewAfter: "2026-11-20T00:00:00Z" },
      { ...base, id: "legacy", expiresAt: "2026-12-01T00:00:00Z" },
      {
        ...base,
        id: "revoked",
        reviewAfter: "2026-01-01T00:00:00Z",
        revoked: true,
      },
      { ...base, id: "garbage", reviewAfter: "not a date" },
    ],
    now,
  );
  expect(result.overdue.map(({ id }) => id)).toEqual([
    "explicit",
    "legacy",
    "garbage",
  ]);
  expect(result.dueSoon).toEqual([]);
});
