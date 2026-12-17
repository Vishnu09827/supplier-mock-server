import dotenv from 'dotenv';
import type { ResponseMode } from './types';

dotenv.config();

const num = (v: string | undefined, d: number): number => (v === undefined || v === '' ? d : Number(v));

export interface Config {
  port: number;
  publicBaseUrl: string;
  nodeEnv: string;
  db: { host: string; port: number; user: string; password: string; database: string; encrypt: boolean; trustServerCertificate: boolean };
  adminToken: string;
  allowLocalHttpCallbacks: boolean;
  autoCreatePartners: boolean;
  defaultResponseMode: ResponseMode;
  maxRetries: number;
  retryBackoffMs: number;
  cxmlVersion: string;
  as2: {
    enabled: boolean;
    localId: string;
    signingCertificatePath: string;
    privateKeyPath: string;
    privateKeyPassphrase: string;
  };
  sftp: {
    enabled: boolean;
    host: string;
    port: number;
    username: string;
    password: string;
    privateKeyPath: string;
    privateKeyPassphrase: string;
    hostKeySha256: string;
    inboundDirectory: string;
    outboundDirectory: string;
    archiveDirectory: string;
    pollIntervalMs: number;
  };
}

const config: Config = {
  port: num(process.env.PORT, 3000),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || `http://localhost:${num(process.env.PORT, 3000)}`).replace(/\/+$/, ''),
  nodeEnv: process.env.NODE_ENV || 'development',
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: num(process.env.DB_PORT, 1433),
    user: process.env.DB_USER || 'sa',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'supplier_mock',
    encrypt: (process.env.DB_ENCRYPT ?? 'true') === 'true',
    trustServerCertificate: (process.env.DB_TRUST_SERVER_CERTIFICATE ?? 'false') === 'true'
  },
  adminToken: process.env.ADMIN_TOKEN || '',
  allowLocalHttpCallbacks: (process.env.ALLOW_LOCAL_HTTP_CALLBACKS ?? (process.env.NODE_ENV !== 'production' ? 'true' : 'false')) === 'true',
  autoCreatePartners: (process.env.AUTO_CREATE_PARTNERS ?? (process.env.NODE_ENV === 'production' ? 'false' : 'true')) === 'true',
  defaultResponseMode: process.env.DEFAULT_RESPONSE_MODE === 'async' ? 'async' : 'sync',
  maxRetries: num(process.env.CALLBACK_MAX_RETRIES, 3),
  retryBackoffMs: num(process.env.CALLBACK_RETRY_BACKOFF_MS, 5000),
  cxmlVersion: process.env.CXML_VERSION || '1.2.050',
  as2: {
    enabled: (process.env.AS2_ENABLED ?? 'false') === 'true',
    localId: process.env.AS2_LOCAL_ID || 'SUPPLIER-MOCK',
    signingCertificatePath: process.env.AS2_SIGNING_CERT_PATH || '',
    privateKeyPath: process.env.AS2_PRIVATE_KEY_PATH || '',
    privateKeyPassphrase: process.env.AS2_PRIVATE_KEY_PASSPHRASE || ''
  },
  sftp: {
    enabled: (process.env.SFTP_ENABLED ?? 'false') === 'true',
    host: process.env.SFTP_HOST || '',
    port: num(process.env.SFTP_PORT, 22),
    username: process.env.SFTP_USERNAME || '',
    password: process.env.SFTP_PASSWORD || '',
    privateKeyPath: process.env.SFTP_PRIVATE_KEY_PATH || '',
    privateKeyPassphrase: process.env.SFTP_PRIVATE_KEY_PASSPHRASE || '',
    hostKeySha256: process.env.SFTP_HOST_KEY_SHA256 || '',
    inboundDirectory: process.env.SFTP_INBOUND_DIRECTORY || '/inbound',
    outboundDirectory: process.env.SFTP_OUTBOUND_DIRECTORY || '/outbound',
    archiveDirectory: process.env.SFTP_ARCHIVE_DIRECTORY || '/archive',
    pollIntervalMs: num(process.env.SFTP_POLL_INTERVAL_MS, 30000)
  }
};

export default config;
