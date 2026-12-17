import { Request, Response } from 'express';
import { query } from '../models/database';
import { handlePurchaseOrder } from '../services/poService';
import { createAs2Mdn, verifyAs2Message } from '../services/as2Service';
import config from '../config';
import type { Partner } from '../types';

const singleHeader = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? value[0] || '' : value || '';

export async function receiveAs2Message(req: Request, res: Response): Promise<void> {
  if (!config.as2.enabled) {
    res.status(404).end();
    return;
  }
  try {
    const from = singleHeader(req.headers['as2-from']).trim();
    const to = singleHeader(req.headers['as2-to']).trim();
    const version = singleHeader(req.headers['as2-version']).trim();
    const messageId = singleHeader(req.headers['message-id']).trim();
    const contentType = singleHeader(req.headers['content-type']).trim();
    if (!from || !to || !messageId || !contentType || !['1.0', '1.1', '1.2'].includes(version) || !Buffer.isBuffer(req.body) ||
        /[\r\n]/.test(from + to + messageId) || messageId.length > 255) {
      res.status(400).json({ error: 'Required AS2 headers or MIME body are missing' });
      return;
    }
    if (to !== config.as2.localId) {
      res.status(400).json({ error: 'AS2 recipient does not match this endpoint' });
      return;
    }

    const [partner] = await query<Partner[]>(
      'SELECT TOP (1) * FROM partners WHERE as2_id = ? AND is_active = 1',
      [from]
    );
    if (!partner) {
      res.status(403).json({ error: 'Unknown AS2 partner' });
      return;
    }
    if (!partner.as2_certificate_path) {
      res.status(403).json({ error: 'AS2 partner certificate is not configured' });
      return;
    }
    const payload = await verifyAs2Message(contentType, req.body, partner.as2_certificate_path);
    const result = await handlePurchaseOrder({
      raw: payload.toString('utf8'),
      headers: req.headers,
      as2: { from, messageId },
      expectedPartnerId: partner.id
    });
    const mdn = await createAs2Mdn(messageId, from, payload, result.status < 400);
    res.set('AS2-Version', '1.2');
    res.set('MIME-Version', '1.0');
    res.status(200).type(mdn.contentType).send(mdn.body);
  } catch (error) {
    console.error('AS2 message processing failed:', error);
    if (typeof error === 'object' && error !== null && 'number' in error &&
        ((error as { number: unknown }).number === 2601 || (error as { number: unknown }).number === 2627)) {
      res.status(409).json({ error: 'AS2 message has already been processed' });
      return;
    }
    res.status(400).json({ error: 'AS2 message could not be verified or processed' });
  }
}
