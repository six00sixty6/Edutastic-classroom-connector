// Classroom stores due dates and times in UTC; teachers think in their school's time zone.

function offsetMs(timestamp, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(timestamp))
      .map((part) => [part.type, Number(part.value)]),
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - timestamp;
}

// "2026-03-30", "09:00" in Europe/London → the matching UTC Date.
export function localToUtc(date, time, timeZone) {
  const [year, month, day] = date.split('-').map(Number);
  const [hours, minutes] = time.split(':').map(Number);
  const wallClock = Date.UTC(year, month - 1, day, hours, minutes);
  let utc = wallClock - offsetMs(wallClock, timeZone);
  const corrected = offsetMs(utc, timeZone);
  if (wallClock - corrected !== utc) utc = wallClock - corrected;
  return new Date(utc);
}

export function classroomDue(date, time, timeZone) {
  const utc = localToUtc(date, time, timeZone);
  return {
    dueDate: { year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate() },
    dueTime: { hours: utc.getUTCHours(), minutes: utc.getUTCMinutes() },
  };
}

export function formatLocal(utc, timeZone) {
  return new Intl.DateTimeFormat('en-GB', { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(utc);
}

export function formatClassroomDue(dueDate, dueTime, timeZone) {
  if (!dueDate) return null;
  const utc = new Date(
    Date.UTC(dueDate.year, dueDate.month - 1, dueDate.day, dueTime?.hours ?? 0, dueTime?.minutes ?? 0),
  );
  return formatLocal(utc, timeZone);
}
