import { createHash } from 'crypto';
import fs from 'fs';
import SftpClient from 'ssh2-sftp-client';
import config from '../config';
import type { FormatName } from '../types';

function assertSftpConfig(): void {
  const credentialsConfigured = Boolean(config.sftp.password || config.sftp.privateKeyPath);
  if (!config.sftp.host || !config.sftp.username || !credentialsConfigured || !config.sftp.hostKeySha256) {
    throw new Error('SFTP requires SFTP_HOST, SFTP_USERNAME, authentication credentials, and SFTP_HOST_KEY_SHA256');
  }
}

export async function openSftpClient(): Promise<SftpClient> {
  assertSftpConfig();
  const client = new SftpClient();
  const privateKey = config.sftp.privateKeyPath
    ? await fs.promises.readFile(config.sftp.privateKeyPath)
    : undefined;
  await client.connect({
    host: config.sftp.host,
    port: config.sftp.port,
    username: config.sftp.username,
    password: config.sftp.password || undefined,
    privateKey,
    passphrase: config.sftp.privateKeyPassphrase || undefined,
    readyTimeout: 10000,
    hostVerifier: (key: Buffer): boolean => {
      const fingerprint = createHash('sha256').update(key).digest('base64').replace(/=+$/g, '');
      return `SHA256:${fingerprint}` === config.sftp.hostKeySha256;
    }
  });
  return client;
}

export async function uploadSftpOutbound(
  id: number,
  format: FormatName,
  kind: string,
  payload: string
): Promise<void> {
  const client = await openSftpClient();
  try {
    await client.mkdir(config.sftp.outboundDirectory, true);
    const fileName = `outbound-${id}-${kind}.${format}`;
    await client.put(Buffer.from(payload, 'utf8'), `${config.sftp.outboundDirectory}/${fileName}`);
  } finally {
    await client.end();
  }
}
