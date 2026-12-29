/**
 * Zero-dependency JSON parsing and runtime shape-guard helpers.
 *
 * Replaces blind `JSON.parse(...) as T` assertions across SQLite stores and
 * CLI commands with contextual syntax & shape validation.
 */

export type TypeGuard<T> = (value: unknown) => value is T;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isNumber(value: unknown): value is number {
  return typeof value === 'number' && !Number.isNaN(value);
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((v) => typeof v === 'string');
}

export function isBooleanRecord(value: unknown): value is Record<string, boolean> {
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((v) => typeof v === 'boolean');
}

export function isArrayOf<T>(itemGuard: TypeGuard<T>): TypeGuard<T[]> {
  return (value: unknown): value is T[] =>
    Array.isArray(value) && value.every((item) => itemGuard(item));
}

export function isNullable<T>(guard: TypeGuard<T>): TypeGuard<T | null> {
  return (value: unknown): value is T | null => value === null || guard(value);
}

export function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

export function parseJsonSafe<T>(
  raw: string,
  guard: TypeGuard<T>,
  context: string,
): { ok: true; value: T } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid JSON in ${context}: ${msg}` };
  }

  if (!guard(parsed)) {
    return { ok: false, error: `Invalid JSON shape in ${context}` };
  }

  return { ok: true, value: parsed };
}

export function parseJson<T>(
  raw: string,
  guard: TypeGuard<T>,
  context: string,
): T {
  const result = parseJsonSafe(raw, guard, context);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.value;
}

export function parseJsonOrDefault<T>(
  raw: string | null | undefined,
  guard: TypeGuard<T>,
  fallback: T,
): T {
  if (raw == null) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return guard(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}
