// Structured JSON logs, one object per line, written to stdout.
// Container platforms (and Azure Monitor Container Insights) collect stdout,
// so the app never manages log files.

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });

function serialise(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    out[key] = value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack }
      : value;
  }
  return out;
}

export function createLogger({
  level = 'info',
  base = {},
  write = (line) => process.stdout.write(line),
  now = () => new Date(),
} = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function log(entryLevel, msg, fields) {
    if (LEVELS[entryLevel] < threshold) {
      return;
    }
    const entry = { time: now().toISOString(), level: entryLevel, msg, ...base, ...serialise(fields) };
    write(`${JSON.stringify(entry)}\n`);
  }

  return Object.freeze({
    level,
    isEnabled: (entryLevel) => LEVELS[entryLevel] >= threshold,
    debug: (msg, fields) => log('debug', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
    child: (fields) => createLogger({ level, base: { ...base, ...fields }, write, now }),
  });
}
