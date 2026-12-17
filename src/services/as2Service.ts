import { execFile } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import config from '../config';
import type { Partner } from '../types';

const execFileAsync = promisify(execFile);
const openssl = process.env.OPENSSL_BIN || 'openssl';

interface MimeEntity {
  headers: string;
  contentType: string;
  body: Buffer;
}

function assertAs2Keys(): void {
  if (!config.as2.signingCertificatePath || !config.as2.privateKeyPath) {
    throw new Error('AS2 requires AS2_SIGNING_CERT_PATH and AS2_PRIVATE_KEY_PATH');
  }
}

async function runOpenSsl(args: string[]): Promise<void> {
  try {
    await execFileAsync(openssl, args, {
      windowsHide: true,
      env: {
        ...process.env,
        AS2_KEY_PASSPHRASE: config.as2.privateKeyPassphrase
      },
      maxBuffer: 1024 * 1024
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const stderr = typeof (error as { stderr?: unknown }).stderr === 'string'
      ? (error as { stderr: string }).stderr.split(/\r?\n/, 1)[0]
      : '';
    throw new Error(code === 'ENOENT'
      ? 'OpenSSL is not installed or OPENSSL_BIN is invalid'
      : `AS2 cryptographic operation failed${stderr ? `: ${stderr}` : ''}`);
  }
}

async function withTempDirectory<T>(work: (directory: string) => Promise<T>): Promise<T> {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'supplier-mock-as2-'));
  try {
    return await work(directory);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

function parseMimeEntity(contentType: string, mime: Buffer): MimeEntity {
  const crlfSeparator = Buffer.from('\r\n\r\n');
  const lfSeparator = Buffer.from('\n\n');
  let separatorIndex = mime.indexOf(crlfSeparator);
  let separatorLength = crlfSeparator.length;
  if (separatorIndex < 0) {
    separatorIndex = mime.indexOf(lfSeparator);
    separatorLength = lfSeparator.length;
  }
  if (separatorIndex < 0) throw new Error('Invalid S/MIME MIME headers');
  const headers = mime.subarray(0, separatorIndex).toString('latin1');
  const unfolded = headers.replace(/\r?\n[ \t]+/g, ' ');
  const contentTypeHeader = unfolded.split(/\r?\n/).find((line) => /^Content-Type:/i.test(line));
  const resolvedType = contentTypeHeader?.replace(/^Content-Type:\s*/i, '').trim() || contentType;
  return {
    headers,
    contentType: resolvedType,
    body: mime.subarray(separatorIndex + separatorLength)
  };
}

function mimeEntity(contentType: string, mime: Buffer): { contentType: string; body: Buffer } {
  const entity = parseMimeEntity(contentType, mime);
  return { contentType: entity.contentType, body: entity.body };
}

function smimeInput(contentType: string, body: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`MIME-Version: 1.0\r\nContent-Type: ${contentType}\r\n\r\n`, 'utf8'),
    body
  ]);
}

function decodeQuotedPrintable(input: Buffer): Buffer {
  const output: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] !== 0x3d) {
      output.push(input[i]);
      continue;
    }
    if (input[i + 1] === 0x0d && input[i + 2] === 0x0a) {
      i += 2;
      continue;
    }
    if (input[i + 1] === 0x0a) {
      i += 1;
      continue;
    }
    const hex = input.subarray(i + 1, i + 3).toString('ascii');
    if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error('Invalid quoted-printable AS2 content');
    output.push(Number.parseInt(hex, 16));
    i += 2;
  }
  return Buffer.from(output);
}

function multipartSignedParts(contentType: string, body: Buffer): { signed: Buffer; signature: Buffer } {
  const boundary = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundaryValue = boundary?.[1] || boundary?.[2];
  if (!boundaryValue) throw new Error('Signed AS2 MIME boundary is missing');
  const marker = Buffer.from(`--${boundaryValue}`, 'ascii');
  const bodyStart = body.indexOf(marker);
  if (bodyStart < 0) throw new Error('Signed AS2 MIME opening boundary is missing');
  const openingEnd = body.indexOf(Buffer.from('\n'), bodyStart);
  if (openingEnd < 0) throw new Error('Signed AS2 MIME opening boundary is incomplete');
  const firstPartStart = openingEnd + 1;
  const nextBoundary = body.indexOf(marker, firstPartStart);
  if (nextBoundary < 0) throw new Error('Signed AS2 MIME signature boundary is missing');
  let signedEnd = nextBoundary;
  if (signedEnd > firstPartStart && body[signedEnd - 1] === 0x0a) {
    signedEnd -= 1;
    if (signedEnd > firstPartStart && body[signedEnd - 1] === 0x0d) signedEnd -= 1;
  }
  const signedPart = body.subarray(firstPartStart, signedEnd);
  const firstLineEnd = signedPart.indexOf(Buffer.from('\n'));
  const firstLine = signedPart.subarray(0, firstLineEnd < 0 ? signedPart.length : firstLineEnd).toString('ascii');
  const hasMimeHeaders = /^(?:Content-Type|Content-Transfer-Encoding|Content-Disposition|MIME-Version):/i.test(firstLine);
  const signedEntity = hasMimeHeaders
    ? parseMimeEntity('application/octet-stream', signedPart)
    : { headers: '', contentType: 'application/octet-stream', body: signedPart };
  const transferEncoding = /^Content-Transfer-Encoding:\s*(.+)$/im.exec(signedEntity.headers)?.[1]?.trim().toLowerCase();
  let signed = signedEntity.body;
  if (transferEncoding === 'base64') {
    signed = Buffer.from(signed.toString('ascii').replace(/\s/g, ''), 'base64');
  } else if (transferEncoding === 'quoted-printable') {
    signed = decodeQuotedPrintable(signed);
  } else if (transferEncoding && !['7bit', '8bit', 'binary'].includes(transferEncoding)) {
    throw new Error('AS2 content transfer encoding is unsupported');
  }
  let signaturePartStart = body.indexOf(Buffer.from('\n'), nextBoundary);
  if (signaturePartStart < 0) throw new Error('Signed AS2 MIME signature part is incomplete');
  signaturePartStart += 1;
  const closingBoundary = body.indexOf(marker, signaturePartStart);
  if (closingBoundary < 0) throw new Error('Signed AS2 MIME closing boundary is missing');
  let signaturePartEnd = closingBoundary;
  if (signaturePartEnd > signaturePartStart && body[signaturePartEnd - 1] === 0x0a) {
    signaturePartEnd -= 1;
    if (signaturePartEnd > signaturePartStart && body[signaturePartEnd - 1] === 0x0d) signaturePartEnd -= 1;
  }
  const signatureEntity = parseMimeEntity('application/pkcs7-signature', body.subarray(signaturePartStart, signaturePartEnd));
  if (!/^application\/(?:x-)?pkcs7-signature\b/i.test(signatureEntity.contentType)) {
    throw new Error('AS2 multipart signature part has an unsupported content type');
  }
  const signatureTransferEncoding = /^Content-Transfer-Encoding:\s*(.+)$/im.exec(signatureEntity.headers)?.[1]?.trim().toLowerCase();
  const signature = signatureTransferEncoding === 'base64'
    ? Buffer.from(signatureEntity.body.toString('ascii').replace(/\s/g, ''), 'base64')
    : signatureEntity.body;
  if (!signature.length) throw new Error('AS2 signature is empty');
  return { signed, signature };
}

async function verifySignedEntity(
  contentType: string,
  body: Buffer,
  certificatePath: string,
  directory: string,
  outputPath: string
): Promise<void> {
  if (/^multipart\/signed\b/i.test(contentType)) {
    const parts = multipartSignedParts(contentType, body);
    const signedPath = path.join(directory, 'signed-content');
    const signaturePath = path.join(directory, 'signature.der');
    await fs.promises.writeFile(signedPath, parts.signed, { mode: 0o600, flag: 'wx' });
    await fs.promises.writeFile(signaturePath, parts.signature, { mode: 0o600, flag: 'wx' });
    await runOpenSsl([
      'cms', '-verify', '-binary', '-inform', 'DER', '-in', signaturePath,
      '-content', signedPath, '-CAfile', certificatePath, '-purpose', 'any', '-out', outputPath
    ]);
    return;
  }
  if (/smime-type\s*=\s*"?signed-data"?/i.test(contentType)) {
    const signedPath = path.join(directory, 'signed.mime');
    await fs.promises.writeFile(signedPath, smimeInput(contentType, body), { mode: 0o600, flag: 'wx' });
    await runOpenSsl([
      'cms', '-verify', '-binary', '-inform', 'SMIME', '-in', signedPath,
      '-CAfile', certificatePath, '-purpose', 'any', '-out', outputPath
    ]);
    return;
  }
  throw new Error('AS2 message must contain a signed S/MIME entity');
}

export async function verifyAs2Message(contentType: string, body: Buffer, peerCertificatePath: string): Promise<Buffer> {
  assertAs2Keys();
  if (!peerCertificatePath) throw new Error('AS2 partner certificate path is required');
  for (const certificatePath of [config.as2.signingCertificatePath, config.as2.privateKeyPath, peerCertificatePath]) {
    await fs.promises.access(certificatePath, fs.constants.R_OK);
  }

  return withTempDirectory(async (directory) => {
    const incoming = path.join(directory, 'incoming.mime');
    const decrypted = path.join(directory, 'decrypted.mime');
    const verified = path.join(directory, 'verified.payload');
    await fs.promises.writeFile(incoming, smimeInput(contentType, body), { mode: 0o600, flag: 'wx' });

    let signedType = contentType;
    let signedBody = body;
    if (/smime-type\s*=\s*"?enveloped-data"?/i.test(contentType)) {
      await runOpenSsl([
        'cms', '-decrypt', '-binary', '-inform', 'SMIME', '-in', incoming,
        '-recip', config.as2.signingCertificatePath,
        '-inkey', config.as2.privateKeyPath,
        '-passin', 'env:AS2_KEY_PASSPHRASE',
        '-out', decrypted
      ]);
      const decryptedEntity = parseMimeEntity('', await fs.promises.readFile(decrypted));
      signedType = decryptedEntity.contentType;
      signedBody = decryptedEntity.body;
    }

    await verifySignedEntity(signedType, signedBody, peerCertificatePath, directory, verified);
    return fs.promises.readFile(verified);
  });
}

export async function createAs2Message(payload: string, partner: Pick<Partner, 'as2_certificate_path'>): Promise<{ contentType: string; body: Buffer }> {
  assertAs2Keys();
  const certificatePath = partner.as2_certificate_path;
  if (!certificatePath) throw new Error('AS2 partner certificate path is required');
  await fs.promises.access(certificatePath, fs.constants.R_OK);

  return withTempDirectory(async (directory) => {
    const source = path.join(directory, 'payload');
    const signed = path.join(directory, 'signed.mime');
    const encrypted = path.join(directory, 'encrypted.mime');
    await fs.promises.writeFile(source, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await runOpenSsl([
      'cms', '-sign', '-binary', '-in', source,
      '-signer', config.as2.signingCertificatePath,
      '-inkey', config.as2.privateKeyPath,
      '-passin', 'env:AS2_KEY_PASSPHRASE',
      '-md', 'sha256', '-outform', 'SMIME', '-out', signed
    ]);
    await runOpenSsl([
      'cms', '-encrypt', '-binary', '-aes256', '-in', signed,
      '-outform', 'SMIME', '-out', encrypted, certificatePath
    ]);
    const entity = mimeEntity('application/pkcs7-mime', await fs.promises.readFile(encrypted));
    return entity;
  });
}

export async function createAs2Mdn(
  messageId: string,
  recipientId: string,
  payload: Buffer,
  processed: boolean
): Promise<{ contentType: string; body: Buffer }> {
  assertAs2Keys();
  const boundary = `as2-signed-${randomUUID()}`;
  const reportBoundary = `as2-report-${randomUUID()}`;
  const disposition = processed ? 'automatic-action/MDN-sent-automatically; processed' : 'automatic-action/MDN-sent-automatically; failed';
  const mic = createHash('sha256').update(payload).digest('base64');
  const reportBody = [
    `--${reportBoundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'AS2 message received.',
    `--${reportBoundary}`,
    'Content-Type: message/disposition-notification',
    '',
    `Reporting-UA: Supplier Mock Server`,
    `Original-Recipient: rfc822; ${recipientId}`,
    `Final-Recipient: rfc822; ${recipientId}`,
    `Original-Message-ID: ${messageId}`,
    `Disposition: ${disposition}`,
    `Received-content-MIC: ${mic}, sha-256`,
    `--${reportBoundary}--`,
    ''
  ].join('\r\n');
  const reportEntity = [
    `Content-Type: multipart/report; report-type=disposition-notification; boundary="${reportBoundary}"`,
    'MIME-Version: 1.0',
    '',
    reportBody
  ].join('\r\n');

  return withTempDirectory(async (directory) => {
    const input = path.join(directory, 'mdn.report');
    const signaturePath = path.join(directory, 'mdn.signature');
    await fs.promises.writeFile(input, reportBody, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await runOpenSsl([
      'cms', '-sign', '-binary', '-in', input,
      '-signer', config.as2.signingCertificatePath,
      '-inkey', config.as2.privateKeyPath,
      '-passin', 'env:AS2_KEY_PASSPHRASE',
      '-md', 'sha256', '-outform', 'DER', '-out', signaturePath
    ]);
    const signature = (await fs.promises.readFile(signaturePath)).toString('base64').match(/.{1,64}/g)?.join('\r\n') || '';
    const signedType = `multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="${boundary}"`;
    const body = [
      `--${boundary}`,
      reportEntity,
      `--${boundary}`,
      'Content-Type: application/pkcs7-signature; name="smime.p7s"',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="smime.p7s"',
      '',
      signature,
      `--${boundary}--`,
      ''
    ].join('\r\n');
    return { contentType: signedType, body: Buffer.from(body, 'utf8') };
  });
}

export async function verifyAs2Mdn(contentType: string, body: Buffer, certificatePath: string, messageId: string): Promise<void> {
  if (!/multipart\/signed|smime-type\s*=\s*"?signed-data"?/i.test(contentType)) {
    throw new Error('AS2 partner returned an unsigned MDN');
  }
  await fs.promises.access(certificatePath, fs.constants.R_OK);
  await withTempDirectory(async (directory) => {
    const verified = path.join(directory, 'mdn.report');
    await verifySignedEntity(contentType, body, certificatePath, directory, verified);
    const report = await fs.promises.readFile(verified, 'utf8');
    const originalMessageId = /^Original-Message-ID:\s*(.+)$/im.exec(report)?.[1]?.trim();
    const disposition = /^Disposition:\s*(.+)$/im.exec(report)?.[1]?.trim();
    if (originalMessageId !== messageId || !disposition || !/;\s*processed(?:\s|$)/i.test(disposition)) {
      throw new Error('AS2 partner returned an invalid or unsuccessful MDN');
    }
  });
}

export function newAs2MessageId(): string {
  return `<${randomUUID()}@supplier-mock>`;
}
