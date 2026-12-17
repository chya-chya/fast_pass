export function parseLinuxCpuCounters(raw) {
  const line = String(raw)
    .split(/\r?\n/)
    .find((candidate) => /^cpu\s/.test(candidate));
  if (!line) throw new Error('Linux aggregate CPU counters are unavailable');
  const values = line.trim().split(/\s+/).slice(1).map(Number);
  if (values.length < 5 || values.some((value) => !Number.isFinite(value))) {
    throw new Error('Linux aggregate CPU counters are invalid');
  }
  return {
    total: values.reduce((sum, value) => sum + value, 0),
    idle: values[3] + values[4],
  };
}

export function calculateLinuxCpuPercent(first, second) {
  const totalDelta = second.total - first.total;
  const idleDelta = second.idle - first.idle;
  if (totalDelta <= 0 || idleDelta < 0 || idleDelta > totalDelta) {
    throw new Error('Linux aggregate CPU counter delta is invalid');
  }
  return ((totalDelta - idleDelta) / totalDelta) * 100;
}

// /proc/<pid>/stat: the command name may contain spaces, so fields are read
// after the closing parenthesis. utime and stime are fields 14 and 15 and use
// the same USER_HZ ticks as the aggregate /proc/stat counters.
export function parseLinuxProcessCpuTicks(raw) {
  const text = String(raw);
  const end = text.lastIndexOf(')');
  if (end < 0) throw new Error('Linux process CPU counters are unavailable');
  const fields = text
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) {
    throw new Error('Linux process CPU counters are invalid');
  }
  return utime + stime;
}

// Share of the whole host's CPU capacity that one process used between two
// readings. Measuring only the k6 process keeps the watchdog's own collection
// bursts out of the generator saturation signal.
export function calculateProcessCpuPercent(first, second) {
  const totalDelta = second.host.total - first.host.total;
  const processDelta = second.processTicks - first.processTicks;
  if (totalDelta <= 0 || processDelta < 0 || processDelta > totalDelta) {
    throw new Error('Linux process CPU counter delta is invalid');
  }
  return (processDelta / totalDelta) * 100;
}
