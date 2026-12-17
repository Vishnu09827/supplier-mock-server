import { query, type ResultSetHeader } from '../models/database';
import config from '../config';
import formats from '../formats';
import type { FormatName, Partner } from '../types';
import { createAs2Message, newAs2MessageId, verifyAs2Mdn } from './as2Service';
import { uploadSftpOutbound } from './sftpClientService';
import { postOutbound, validateOutboundUrl } from '../security/outboundUrl';

export interface OutboundRow {
  id: number;
  po_id: number | null;
  partner_id: number;
  format: FormatName;
  kind: string;
  raw_payload: string;
  target_url: string | null;
  status: 'pending' | 'sent' | 'failed';
  http_status: number | null;
  attempts: number;
  last_error: string | null;
  scheduled_for: string | Date | null;
  transport: 'http' | 'as2' | 'sftp';
}

const timers = new Map<number, NodeJS.Timeout>();

export interface CreateOutboundArgs {
  poId: number | null;
  partner: Pick<Partner, 'id'>;
  format: FormatName;
  kind: 'ack' | 'response' | 'confirmation' | 'invoice' | 'asn';
  payload: string;
  targetUrl?: string | null;
  status?: 'pending' | 'sent';
  delayMs?: number;
  transport?: 'http' | 'as2' | 'sftp';
}

export async function createOutbound(a: CreateOutboundArgs): Promise<number> {
  const status = a.status ?? 'pending';
  const res = await query<ResultSetHeader>(
    `INSERT INTO outbound_messages (po_id, partner_id, format, kind, raw_payload, target_url, transport, status, scheduled_for, sent_at)
     OUTPUT INSERTED.id AS insertId
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, DATEADD(SECOND, ?, SYSUTCDATETIME()), ${status === 'sent' ? 'SYSUTCDATETIME()' : 'NULL'})`,
    [a.poId, a.partner.id, a.format, a.kind, a.payload, a.targetUrl ?? null, a.transport ?? 'http', status, Math.ceil((a.delayMs ?? 0) / 1000)]
  );
  return res.insertId;
}

export function schedule(id: number, delayMs = 0): void {
  const existing = timers.get(id);
  if (existing) clearTimeout(existing);
  timers.set(id, setTimeout(() => attemptSend(id).catch((e) => console.error('[outbound]', id, e)), delayMs));
}

export async function attemptSend(id: number): Promise<OutboundRow | undefined> {
  timers.delete(id);
  const [row] = await query<OutboundRow[]>('SELECT * FROM outbound_messages WHERE id = ?', [id]);
  if (!row || row.status === 'sent' || (row.transport !== 'sftp' && !row.target_url)) return row;
  const [partner] = await query<Pick<Partner, 'callback_auth' | 'as2_id' | 'as2_url' | 'as2_certificate_path'>[]>(
    'SELECT callback_auth, as2_id, as2_url, as2_certificate_path FROM partners WHERE id = ?',
    [row.partner_id]
  );

  const attempts = row.attempts + 1;
  const headers: Record<string, string> = { 'Content-Type': formats[row.format].contentType };
  if (partner?.callback_auth) headers.Authorization = partner.callback_auth;

  try {
    let responseStatus: number | null = null;
    if (row.transport === 'sftp') {
      await uploadSftpOutbound(row.id, row.format, row.kind, row.raw_payload);
    } else {
      if (!row.target_url) throw new Error('Outbound destination URL is missing');
      const target = await validateOutboundUrl(row.target_url);
      let payload: string | Buffer = row.raw_payload;
      let as2MessageId = '';
      let as2CertificatePath: string | undefined;
      if (row.transport === 'as2') {
        if (!partner?.as2_id || !partner.as2_certificate_path) throw new Error('AS2 partner identity and certificate are required');
        as2CertificatePath = partner.as2_certificate_path;
        const entity = await createAs2Message(row.raw_payload, partner);
        payload = entity.body;
        as2MessageId = newAs2MessageId();
        Object.assign(headers, {
          'Content-Type': entity.contentType,
          'MIME-Version': '1.0',
          'AS2-Version': '1.2',
          'AS2-From': config.as2.localId,
          'AS2-To': partner.as2_id,
          'Message-ID': as2MessageId,
          'Disposition-Notification-To': '<as2@localhost>',
          'Disposition-Notification-Options': 'signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256'
        });
      }
      const response = await postOutbound(target, headers, payload);
      if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
      responseStatus = response.status;
      if (row.transport === 'as2') {
        const mdnType = response.contentType || '';
        if (!as2CertificatePath) throw new Error('AS2 partner certificate is required to verify its MDN');
        await verifyAs2Mdn(mdnType, response.body, as2CertificatePath, as2MessageId);
      }
    }
    await query(
      "UPDATE outbound_messages SET status='sent', http_status=?, attempts=?, last_error=NULL, sent_at=SYSUTCDATETIME() WHERE id=?",
      [responseStatus, attempts, id]
    );
    console.log(`[outbound] #${id} ${row.kind} delivered via ${row.transport}`);
  } catch (err) {
    const failure = (err as Error).message;
    const msg = /^HTTP \d{3}$/.test(failure) ? failure : 'Outbound delivery failed';
    const final = attempts >= config.maxRetries;
    const backoff = config.retryBackoffMs * attempts;
    await query(
      'UPDATE outbound_messages SET status=?, attempts=?, last_error=?, scheduled_for=DATEADD(SECOND, ?, SYSUTCDATETIME()) WHERE id=?',
      [final ? 'failed' : 'pending', attempts, msg.slice(0, 500), Math.round(backoff / 1000), id]
    );
    console.warn(`[outbound] #${id} attempt ${attempts} failed: ${msg}${final ? ' (giving up)' : ''}`);
    if (!final) schedule(id, backoff);
  }
  const [after] = await query<OutboundRow[]>('SELECT * FROM outbound_messages WHERE id = ?', [id]);
  return after;
}

/** After a restart, pick up messages that were waiting to be delivered. */
export async function recoverPending(): Promise<void> {
  const rows = await query<Pick<OutboundRow, 'id' | 'scheduled_for'>[]>(
    "SELECT id, scheduled_for FROM outbound_messages WHERE status='pending' AND (target_url IS NOT NULL OR transport='sftp')"
  );
  for (const r of rows) {
    const wait = r.scheduled_for ? Math.max(0, new Date(r.scheduled_for).getTime() - Date.now()) : 0;
    schedule(r.id, wait);
  }
  if (rows.length) console.log(`[outbound] re-scheduled ${rows.length} pending message(s)`);
}
