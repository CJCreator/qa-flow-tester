export interface EnvIntOptions<D extends number | undefined> {
  /** Used when the setting is unset, empty, not a plain whole number, or outside min..max. */
  default: D;
  min?: number;
  max?: number;
}

/**
 * Reads a whole-number setting from the environment. Only a plain whole number is taken (surrounding spaces
 * are ignored; a leading minus only when `min` is below zero), and only within min..max. Anything else, and
 * an unset or empty value, gives the default.
 */
export function envInt<D extends number | undefined>(
  env: Record<string, string | undefined>,
  name: string,
  options: EnvIntOptions<D>
): number | D {
  const raw = env[name]?.trim();
  if (!raw) return options.default;
  const allowNegative = options.min !== undefined && options.min < 0;
  if (!(allowNegative ? /^-?\d+$/ : /^\d+$/).test(raw)) return options.default;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return options.default;
  if (options.min !== undefined && n < options.min) return options.default;
  if (options.max !== undefined && n > options.max) return options.default;
  return n;
}
