/**
 * The balance routes' answers on the wire (§144 t-1216): every `bigint` as a
 * decimal string, since a JSON number loses precision past 2^53 and
 * `JSON.stringify` refuses a `bigint` outright. Dates are left to JSON.
 */

/** `value` with every `bigint` inside it turned into a decimal string. */
export type Wire<T> = T extends bigint
  ? string
  : T extends Date
    ? Date
    : T extends readonly (infer U)[]
      ? Wire<U>[]
      : T extends object
        ? { [K in keyof T]: Wire<T[K]> }
        : T;

/** Turn every `bigint` in `value` into a decimal string. */
export function toWire<T>(value: T): Wire<T> {
  return convert(value) as Wire<T>;
}

function convert(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(convert);
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, convert(inner)]));
}
