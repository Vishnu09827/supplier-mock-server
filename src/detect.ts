import type { FormatName } from './types';

export function detectFormat(raw: string | undefined | null): FormatName | null {
  const t = String(raw || '').replace(/^\uFEFF/, '').trimStart();
  if (/<cXML[\s>]/.test(t) && /^(<\?xml|<!DOCTYPE|<cXML)/i.test(t)) return 'cxml';
  if (t.startsWith('ISA')) return 'x12';
  if (t.startsWith('UNA') || t.startsWith('UNB')) return 'edifact';
  return null;
}
