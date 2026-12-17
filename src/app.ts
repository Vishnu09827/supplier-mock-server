import express from 'express';
import path from 'path';
import swaggerUi from 'swagger-ui-express';
import { query } from './models/database';
import adminRoutes from './routes/adminRoutes';
import inboundRoutes from './routes/inboundRoutes';
import config from './config';
import { createAsn, createInvoice } from './controllers/fulfillmentController';

if (config.nodeEnv === 'production' && !config.adminToken) {
  throw new Error('ADMIN_TOKEN must be configured when NODE_ENV=production');
}
if (config.as2.enabled && (!config.as2.signingCertificatePath || !config.as2.privateKeyPath)) {
  throw new Error('AS2_ENABLED requires AS2_SIGNING_CERT_PATH and AS2_PRIVATE_KEY_PATH');
}
if (config.sftp.enabled && (
  !config.sftp.host ||
  !config.sftp.username ||
  (!config.sftp.password && !config.sftp.privateKeyPath) ||
  !/^SHA256:[A-Za-z0-9+/]+={0,2}$/.test(config.sftp.hostKeySha256)
)) {
  throw new Error('SFTP_ENABLED requires connection credentials and a valid SHA256 host-key fingerprint');
}
const app = express();
const publicBaseUrl = new URL(config.publicBaseUrl);
if (!['http:', 'https:'].includes(publicBaseUrl.protocol) || publicBaseUrl.username || publicBaseUrl.password ||
    publicBaseUrl.search || publicBaseUrl.hash || (config.nodeEnv === 'production' && publicBaseUrl.protocol !== 'https:')) {
  throw new Error('PUBLIC_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment; production requires HTTPS');
}
app.disable('x-powered-by');
app.use(inboundRoutes);
app.use('/admin', adminRoutes);
app.post('/admin/pos/:id/invoice', createInvoice);
app.post('/admin/pos/:id/asn', createAsn);
app.get('/health', async (_req, res) => {
  try {
    await query('SELECT 1 AS ok');
    res.json({ ok: true });
  } catch (error) {
    console.error('Health check database query failed:', error);
    res.status(503).json({ ok: false });
  }
});

const openApiPath = path.join(__dirname, '..', 'openapi.json');
const openApi = require(openApiPath) as swaggerUi.JsonObject;
app.get('/openapi.json', (_req, res) => res.json(openApi));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApi));

export default app;
