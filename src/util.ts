const p2 = (n: number): string => String(n).padStart(2, '0');

export const ymd = (d: Date): string => `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}`;
export const yymmdd = (d: Date): string => ymd(d).slice(2);
export const hm = (d: Date): string => `${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}`;
export const isoDate = (d: Date): string => d.toISOString().slice(0, 10);
export const isoTs = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, '+00:00');
export const addDays = (d: Date, n: number): Date => new Date(d.getTime() + n * 86400000);
export const round2 = (n: number): number => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const xmlEscape = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** 'YYYYMMDD' -> 'YYYY-MM-DD' (null if not a date) */
export const fromYmd = (s?: string | null): string | null =>
  /^\d{8}/.test(s || '') ? `${s!.slice(0, 4)}-${s!.slice(4, 6)}-${s!.slice(6, 8)}` : null;

export const uid = (): string => `${Date.now()}.${Math.random().toString(36).slice(2, 10)}@supplier-mock`;
