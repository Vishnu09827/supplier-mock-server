import express, { Request, Response } from 'express';
import { handlePurchaseOrder } from '../services/poService';
import type { FormatName } from '../types';
import { sleep } from '../util';

export const rawBody = (limit = '5mb') => express.raw({ type: () => true, limit });

export const receivePurchaseOrder =
  (forcedFormat: FormatName | null) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      const result = await handlePurchaseOrder({ raw: body, headers: req.headers, forcedFormat });
      if (result.delayMs) await sleep(result.delayMs);
      res.status(result.status).type(result.contentType).send(result.body);
    } catch (error) {
      console.error('Purchase order processing failed:', error);
      res.status(500).type('text/plain').send('Internal server error\n');
    }
  };
