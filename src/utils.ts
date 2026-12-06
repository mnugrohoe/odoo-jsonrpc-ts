import type { Many2OneValue } from './types.ts';

/** Convert a raw many2one value (`[id, name]` | `false`) into `{ id, name }` | `null`. */
export function m2o(value: unknown): { id: number; name: string } | null {
  if (Array.isArray(value) && typeof value[0] === 'number') {
    return { id: value[0], name: String(value[1] ?? '') };
  }
  return null;
}

/** Id of a many2one value, or `null`. */
export function m2oId(value: Many2OneValue | unknown): number | null {
  return Array.isArray(value) && typeof value[0] === 'number' ? value[0] : null;
}

/**
 * Odoo sends `false` for empty char/date/many2one/... fields.
 * Turns `false` into `null` for every key except those listed in `booleanFields`.
 */
export function falseToNull<T extends Record<string, unknown>>(
  record: T,
  booleanFields: readonly string[] = [],
): T {
  const out: Record<string, unknown> = {};
  for (const key in record) {
    const v = record[key];
    out[key] = v === false && !booleanFields.includes(key) ? null : v;
  }
  return out as T;
}

/**
 * x2many write commands (Odoo `fields.Command`), so you don't have to remember the magic numbers.
 */
export const Command = {
  create: (values: Record<string, unknown>) => [0, 0, values] as const,
  update: (id: number, values: Record<string, unknown>) => [1, id, values] as const,
  delete: (id: number) => [2, id, 0] as const,
  unlink: (id: number) => [3, id, 0] as const,
  link: (id: number) => [4, id, 0] as const,
  clear: () => [5, 0, 0] as const,
  set: (ids: number[]) => [6, 0, ids] as const,
};

/** Odoo datetime strings are UTC `YYYY-MM-DD HH:MM:SS`. */
export function parseOdooDatetime(value: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null;
  return new Date(value.replace(' ', 'T') + 'Z');
}

/** Format a Date to Odoo's UTC datetime string. */
export function toOdooDatetime(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

/** Format a Date to Odoo date string (`YYYY-MM-DD`) using local calendar date. */
export function toOdooDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Split an array into chunks of `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
