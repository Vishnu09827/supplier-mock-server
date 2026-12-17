import { Request, RequestHandler, Response } from 'express';
import { query, type ResultSetHeader } from '../models/database';
import { SCENARIOS } from '../types';
import { attemptSend } from '../services/outboundService';
import { rebuildResponse } from '../services/poService';
import type { Partner } from '../types';

const PARTNER_FIELDS = [
  'name', 'format', 'buyer_id', 'buyer_qualifier', 'supplier_id', 'supplier_qualifier', 'shared_secret',
  'callback_url', 'callback_auth', 'response_mode', 'default_scenario', 'default_delay_ms', 'is_active',
  'as2_id', 'as2_url', 'as2_certificate_path'
] as const;
const SCENARIO_FIELDS = ['partner_id', 'match_type', 'match_value', 'scenario', 'delay_ms', 'priority', 'is_active'] as const;
const CATALOG_FIELDS = ['sku', 'supplier_part_id', 'buyer_part_id', 'description', 'unit_of_measure', 'unit_price', 'currency', 'is_active'] as const;

const wrap =
  (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res) => {
    void fn(req, res).catch((error: unknown) => {
      console.error('Admin request failed:', error);
      if (!res.headersSent) res.status(500).json({ error: 'internal server error' });
    });
  };

function pick(body: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((field) => body?.[field] !== undefined).map((field) => [field, body[field]]));
}

function insertStatement(table: string, data: Record<string, unknown>): { statement: string; params: unknown[] } {
  const keys = Object.keys(data);
  if (!keys.length) throw new Error('At least one field is required');
  return {
    statement: `INSERT INTO ${table} (${keys.map((key) => `[${key}]`).join(', ')}) OUTPUT INSERTED.id AS insertId VALUES (${keys.map(() => '?').join(', ')})`,
    params: keys.map((key) => data[key])
  };
}

function updateStatement(table: string, data: Record<string, unknown>, id: string): { statement: string; params: unknown[] } {
  const keys = Object.keys(data);
  return {
    statement: `UPDATE ${table} SET ${keys.map((key) => `[${key}] = ?`).join(', ')} WHERE id = ?`,
    params: [...keys.map((key) => data[key]), id]
  };
}

function publicPartner(partner: Partner | undefined): Record<string, unknown> | null {
  if (!partner) return null;
  const { shared_secret: _sharedSecret, callback_auth: _callbackAuth, as2_certificate_path: _certificatePath, ...publicFields } = partner;
  return publicFields;
}

const limitOf = (req: Request): number => Math.min(Number(req.query.limit) || 50, 500);

export const listScenarioNames: RequestHandler = (_req, res) => res.json(SCENARIOS);

export const listPartners = wrap(async (_req, res) => {
  const partners = await query<Partner[]>('SELECT * FROM partners ORDER BY id');
  res.json(partners.map((partner) => publicPartner(partner)));
});

export const createPartner = wrap(async (req, res) => {
  const data = pick(req.body, PARTNER_FIELDS);
  if (!data.name || !data.format || !data.buyer_id || !data.supplier_id) {
    res.status(400).json({ error: 'name, format, buyer_id and supplier_id are required' });
    return;
  }
  if (!['cxml', 'x12', 'edifact'].includes(String(data.format))) {
    res.status(400).json({ error: 'format must be cxml, x12 or edifact' });
    return;
  }
  if (data.response_mode !== undefined && !['sync', 'async'].includes(String(data.response_mode))) {
    res.status(400).json({ error: 'response_mode must be sync or async' });
    return;
  }
  const insert = insertStatement('partners', data);
  const result = await query<ResultSetHeader>(insert.statement, insert.params);
  const [partner] = await query<Partner[]>('SELECT * FROM partners WHERE id=?', [result.insertId]);
  res.status(201).json(publicPartner(partner));
});

export const updatePartner = wrap(async (req, res) => {
  const data = pick(req.body, PARTNER_FIELDS);
  if (Object.keys(data).length) {
    const update = updateStatement('partners', data, req.params.id);
    await query(update.statement, update.params);
  }
  const [partner] = await query<Partner[]>('SELECT * FROM partners WHERE id=?', [req.params.id]);
  if (!partner) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json(publicPartner(partner));
});

export const deletePartner = wrap(async (req, res) => {
  await query('DELETE FROM partners WHERE id=?', [req.params.id]);
  res.status(204).end();
});

export const listScenarios = wrap(async (_req, res) => {
  res.json(await query('SELECT * FROM scenarios ORDER BY priority DESC, id'));
});

export const createScenario = wrap(async (req, res) => {
  const data = pick(req.body, SCENARIO_FIELDS);
  if (!(SCENARIOS as readonly string[]).includes(String(data.scenario))) {
    res.status(400).json({ error: 'unknown scenario', allowed: SCENARIOS });
    return;
  }
  if (!['po_prefix', 'sku'].includes(String(data.match_type)) || !data.match_value) {
    res.status(400).json({ error: 'match_type and match_value are required' });
    return;
  }
  const insert = insertStatement('scenarios', data);
  const result = await query<ResultSetHeader>(insert.statement, insert.params);
  res.status(201).json({ id: result.insertId, ...data });
});

export const deleteScenario = wrap(async (req, res) => {
  await query('DELETE FROM scenarios WHERE id=?', [req.params.id]);
  res.status(204).end();
});

export const listMessages = wrap(async (req, res) => {
  res.json(await query('SELECT TOP (?) * FROM inbound_messages ORDER BY id DESC', [limitOf(req)]));
});

export const listPurchaseOrders = wrap(async (req, res) => {
  res.json(await query(
    'SELECT TOP (?) id, partner_id, po_number, order_date, currency, status, scenario, created_at FROM purchase_orders ORDER BY id DESC',
    [limitOf(req)]
  ));
});

export const getPurchaseOrder = wrap(async (req, res) => {
  const [po] = await query<{ id: number }[]>('SELECT * FROM purchase_orders WHERE id=?', [req.params.id]);
  if (!po) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({
    ...po,
    lines: await query('SELECT * FROM po_lines WHERE po_id=? ORDER BY line_no', [po.id]),
    outbound: await query(
      'SELECT id, kind, status, http_status, attempts, last_error, target_url, sent_at FROM outbound_messages WHERE po_id=? ORDER BY id',
      [po.id]
    )
  });
});

export const resendPurchaseOrder = wrap(async (req, res) => {
  const outbound = await rebuildResponse(req.params.id);
  if (!outbound) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (!outbound.hasTarget) {
    res.status(409).json({ error: 'no outbound transport is configured', outboundId: outbound.id });
    return;
  }
  res.json(await attemptSend(outbound.id));
});

export const listOutbound = wrap(async (req, res) => {
  res.json(await query('SELECT TOP (?) * FROM outbound_messages ORDER BY id DESC', [limitOf(req)]));
});

export const resendOutbound = wrap(async (req, res) => {
  await query("UPDATE outbound_messages SET status='pending', attempts=0 WHERE id=?", [req.params.id]);
  const result = await attemptSend(Number(req.params.id));
  if (!result) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json(result);
});

export const listCatalogItems = wrap(async (req, res) => {
  res.json(await query(
    'SELECT TOP (?) id, sku, supplier_part_id, buyer_part_id, description, unit_of_measure, unit_price, currency, is_active FROM catalog_items ORDER BY sku',
    [limitOf(req)]
  ));
});

function validateCatalogItem(data: Record<string, unknown>, partial: boolean): string | null {
  if (!partial && (!data.sku || !data.supplier_part_id || !data.description || data.unit_price === undefined)) {
    return 'sku, supplier_part_id, description, and unit_price are required';
  }
  if (data.unit_price !== undefined && (typeof data.unit_price !== 'number' || !Number.isFinite(data.unit_price) || data.unit_price < 0)) {
    return 'unit_price must be a non-negative number';
  }
  if (data.currency !== undefined && !/^[A-Z]{3}$/.test(String(data.currency))) {
    return 'currency must be a three-letter uppercase code';
  }
  if (data.is_active !== undefined && typeof data.is_active !== 'boolean' && data.is_active !== 0 && data.is_active !== 1) {
    return 'is_active must be a boolean';
  }
  const maxLengths = { sku: 100, supplier_part_id: 100, buyer_part_id: 100, description: 255, unit_of_measure: 10 } as const;
  for (const field of Object.keys(maxLengths) as Array<keyof typeof maxLengths>) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || !value.trim()) return `${field} must be a non-empty string`;
    if (value.length > maxLengths[field]) return `${field} must be at most ${maxLengths[field]} characters`;
  }
  return null;
}

export const createCatalogItem = wrap(async (req, res) => {
  const data = pick(req.body, CATALOG_FIELDS);
  const error = validateCatalogItem(data, false);
  if (error) {
    res.status(400).json({ error });
    return;
  }
  const insert = insertStatement('catalog_items', data);
  const result = await query<ResultSetHeader>(insert.statement, insert.params);
  const [item] = await query<Record<string, unknown>[]>('SELECT * FROM catalog_items WHERE id = ?', [result.insertId]);
  res.status(201).json(item);
});

export const updateCatalogItem = wrap(async (req, res) => {
  const data = pick(req.body, CATALOG_FIELDS);
  const error = validateCatalogItem(data, true);
  if (error) {
    res.status(400).json({ error });
    return;
  }
  const [existing] = await query<{ id: number }[]>('SELECT id FROM catalog_items WHERE id = ?', [req.params.id]);
  if (!existing) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (Object.keys(data).length) {
    const update = updateStatement('catalog_items', data, req.params.id);
    await query(update.statement, update.params);
  }
  const [item] = await query<Record<string, unknown>[]>('SELECT * FROM catalog_items WHERE id = ?', [req.params.id]);
  res.json(item);
});

export const deleteCatalogItem = wrap(async (req, res) => {
  await query('DELETE FROM catalog_items WHERE id = ?', [req.params.id]);
  res.status(204).end();
});
