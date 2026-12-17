import { config } from '../config.js';

const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: config.timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The puzzle calendar date ("YYYY-MM-DD") in New York time for a given instant. */
export function puzzleDate(at = new Date()) {
  return fmt.format(at);
}

/** Adds whole days to a "YYYY-MM-DD" string. */
export function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function today() {
  return puzzleDate();
}

export function yesterday() {
  return addDays(today(), -1);
}

/** Milliseconds until the next midnight in New York. */
export function msUntilNextPuzzle(now = new Date()) {
  const tomorrow = addDays(puzzleDate(now), 1);
  // Binary search for the rollover instant; DST-safe without a tz library.
  let lo = now.getTime();
  let hi = lo + 26 * 3600 * 1000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (puzzleDate(new Date(mid)) >= tomorrow) hi = mid;
    else lo = mid;
  }
  return hi - now.getTime();
}
