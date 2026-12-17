import { Request, Response, RequestHandler } from 'express';
import config from '../config';
import { createOutbound, schedule } from '../services/outboundService';
import { buildAsn, buildInvoice, loadCxmlOrder } from '../services/fulfillmentDocumentService';
import { outboundDestination } from '../services/poService';

const respond =
  (kind: 'invoice' | 'asn'): RequestHandler =>
  async (req: Request, res: Response): Promise<void> => {
    const poId = Number(req.params.id);
    if (!Number.isSafeInteger(poId) || poId <= 0) {
      res.status(400).json({ error: 'invalid purchase-order id' });
      return;
    }
    try {
      const loaded = await loadCxmlOrder(poId);
      if (!loaded) {
        res.status(404).json({ error: 'purchase order not found' });
        return;
      }
      const payload = kind === 'invoice'
        ? await buildInvoice(loaded.order, config.cxmlVersion)
        : await buildAsn(loaded.order, config.cxmlVersion);
      const destination = outboundDestination(loaded.partner);
      const id = await createOutbound({
        poId,
        partner: loaded.partner,
        format: 'cxml',
        kind,
        payload,
        ...destination
      });
      if (destination.targetUrl || destination.transport === 'sftp') schedule(id);
      res.status(202).json({
        outboundId: id,
        kind,
        status: 'pending',
        deliveryConfigured: Boolean(destination.targetUrl) || destination.transport === 'sftp'
      });
    } catch (error) {
      if (error instanceof Error && /Only accepted|only supported|no confirmed quantities/.test(error.message)) {
        res.status(409).json({ error: error.message });
        return;
      }
      console.error(`Failed to create ${kind} for PO #${poId}:`, error);
      res.status(500).json({ error: 'failed to create fulfillment document' });
    }
  };

export const createInvoice = respond('invoice');
export const createAsn = respond('asn');
