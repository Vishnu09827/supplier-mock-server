import path from 'path';
import { randomUUID } from 'crypto';
import SftpClient from 'ssh2-sftp-client';
import config from '../config';
import { handlePurchaseOrder } from './poService';
import { openSftpClient } from './sftpClientService';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
let polling = false;
let pollTimer: NodeJS.Timeout | undefined;

const safeFileName = (name: string): string => path.posix.basename(name).replace(/[^A-Za-z0-9._-]/g, '_');

async function asBuffer(value: Buffer | string | NodeJS.ReadableStream): Promise<Buffer> {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  const chunks: Buffer[] = [];
  for await (const chunk of value) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function processInboundFile(client: SftpClient, name: string, size: number): Promise<void> {
  if (size > MAX_FILE_BYTES) {
    console.warn(`[sftp] skipped oversized inbound file: ${safeFileName(name)}`);
    return;
  }
  const fileName = path.posix.basename(name);
  if (fileName !== name || fileName === '.' || fileName === '..') throw new Error('Invalid SFTP inbox filename');
  const source = path.posix.join(config.sftp.inboundDirectory, fileName);
  const stagedName = `${safeFileName(fileName)}.${randomUUID()}.processing`;
  const staged = path.posix.join(config.sftp.inboundDirectory, stagedName);
  await client.rename(source, staged);

  try {
    const raw = await asBuffer(client.createReadStream(staged));
    const result = await handlePurchaseOrder({
      raw: raw.toString('utf8'),
      headers: { 'x-transport': 'sftp' }
    });
    await client.mkdir(config.sftp.outboundDirectory, true);
    await client.put(
      Buffer.from(result.body, 'utf8'),
      path.posix.join(config.sftp.outboundDirectory, `response-${randomUUID()}.txt`)
    );
    await client.mkdir(config.sftp.archiveDirectory, true);
    const archiveName = result.status < 400 ? stagedName : `${stagedName}.failed`;
    await client.rename(staged, path.posix.join(config.sftp.archiveDirectory, archiveName));
  } catch (error) {
    console.error(`[sftp] failed to process inbound file ${safeFileName(fileName)}:`, error);
    try {
      await client.mkdir(config.sftp.archiveDirectory, true);
      await client.rename(staged, path.posix.join(config.sftp.archiveDirectory, `${stagedName}.failed`));
    } catch (archiveError) {
      console.error(`[sftp] unable to quarantine failed file ${safeFileName(fileName)}:`, archiveError);
    }
    throw error;
  }
}

export async function pollSftpInbox(): Promise<void> {
  if (!config.sftp.enabled || polling) return;
  polling = true;
  const client = await openSftpClient().catch((error: unknown) => {
    polling = false;
    throw error;
  });
  try {
    const entries = await client.list(config.sftp.inboundDirectory);
    for (const entry of entries) {
      if (entry.type !== '-' || entry.name.startsWith('.') || entry.name.endsWith('.processing')) continue;
      try {
        await processInboundFile(client, entry.name, entry.size);
      } catch {
        // The failure is logged at the file boundary; continue with other inbox files.
      }
    }
  } finally {
    polling = false;
    await client.end();
  }
}

export function startSftpPolling(): () => void {
  if (!config.sftp.enabled) return () => undefined;
  let active = true;
  const run = async (): Promise<void> => {
    if (!active) return;
    try {
      await pollSftpInbox();
    } catch (error) {
      console.error('[sftp] inbox poll failed:', error);
    } finally {
      if (active) {
        pollTimer = setTimeout(() => void run(), config.sftp.pollIntervalMs);
        pollTimer.unref();
      }
    }
  };
  void run();
  return () => {
    active = false;
    if (pollTimer) clearTimeout(pollTimer);
  };
}
