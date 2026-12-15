// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors

/** How a window relative to now is read. An agent knows today's date and,
 * left to it, reads "the last 30 days" as the 30 days before today. Over data
 * that stops before today (a copy, a snapshot, a bucket no longer written, an
 * ingest that lags) that window is empty or partial, and the agent answers
 * for it anyway. Counting back from the newest row gives the same window over
 * data that is current and the right one over data that is not, so the rule
 * holds for every connection. */
export const DATA_WINDOWS_TEXT =
  "A window relative to now - the last 30 days, this week, this month, recently - counts back from the " +
  "newest row of the tables the question reads: find the largest value of their time column first. Where " +
  "that is before today's date, count back from it rather than from today, and state the dates the window " +
  "covers.";
