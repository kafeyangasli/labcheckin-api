import { Timestamp } from "firebase-admin/firestore";

const isoDate = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2}))?$/;

export function decodeSessionTimestamp(value: unknown): Timestamp | null {
  if (value instanceof Timestamp) return value;

  let date: Date;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    date = new Date(value);
  } else if (typeof value === "string" && value.trim()) {
    const input = value.trim();
    date = new Date(input);
    if (isoDate.test(input)) {
      const day = input.slice(0, 10);
      const midnight = new Date(`${day}T00:00:00.000Z`);
      if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return null;
    } else if (date.toUTCString() !== input) {
      // Reject local times and locale-dependent strings. Canonical UTC strings round-trip.
      return null;
    }
  } else {
    return null;
  }

  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
  return Timestamp.fromDate(date);
}

export function decodeSessionInterval(start: unknown, end: unknown) {
  const startsAt = decodeSessionTimestamp(start);
  const endsAt = decodeSessionTimestamp(end);
  return startsAt && endsAt && startsAt.valueOf() < endsAt.valueOf() ? { startsAt, endsAt } : null;
}
