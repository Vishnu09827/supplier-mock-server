import { lookup } from 'dns/promises';
import http from 'http';
import https, { RequestOptions } from 'https';
import { isIP } from 'net';
import config from '../config';

export interface SafeOutboundTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export interface OutboundResponse {
  status: number;
  contentType: string | null;
  body: Buffer;
}

function isPrivateIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19));
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1' || normalized.startsWith('::ffff:') ||
      normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('ff') ||
      normalized.startsWith('2001:db8:') || /^fe[89ab]/.test(normalized)) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  return mapped ? isPrivateIpv4(mapped[1]) : false;
}

function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  return version === 4 ? isPrivateIpv4(address) : version === 6 ? isPrivateIpv6(address) : true;
}

export async function validateOutboundUrl(value: string): Promise<SafeOutboundTarget> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Outbound destination URL is invalid');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('Outbound destination must be an HTTP(S) URL without credentials or fragments');
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const localHost = ['localhost', '127.0.0.1', '::1'].includes(hostname);
  const allowLocal = config.allowLocalHttpCallbacks && localHost;
  if (url.protocol === 'http:' && !allowLocal) {
    throw new Error('Outbound HTTP destinations are disabled; use HTTPS');
  }
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) as 4 | 6 }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || (!allowLocal && addresses.some(({ address }) => isPrivateAddress(address)))) {
    throw new Error('Outbound destination resolves to a restricted network address');
  }
  const resolved = addresses[0];
  if (resolved.family !== 4 && resolved.family !== 6) throw new Error('Outbound destination resolved to an unsupported address');
  return { url, address: resolved.address, family: resolved.family };
}

export function postOutbound(
  target: SafeOutboundTarget,
  headers: Record<string, string>,
  payload: string | Buffer
): Promise<OutboundResponse> {
  const { url } = target;
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const requestOptions: RequestOptions = {
    protocol: url.protocol,
    hostname: target.address,
    port: url.port ? Number(url.port) : undefined,
    path: `${url.pathname}${url.search}`,
    method: 'POST',
    headers: {
      ...headers,
      Host: url.host,
      'Content-Length': body.byteLength
    },
    family: target.family,
    agent: false,
    signal: AbortSignal.timeout(10000)
  };
  const requestFunction = url.protocol === 'https:' ? https.request : http.request;
  if (url.protocol === 'https:') requestOptions.servername = url.hostname.replace(/^\[|\]$/g, '');

  return new Promise((resolve, reject) => {
    const request = requestFunction(requestOptions, (response) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      response.on('data', (chunk: Buffer | string) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += data.byteLength;
        if (totalBytes > 1024 * 1024) {
          request.destroy(new Error('Outbound response exceeded the size limit'));
          return;
        }
        chunks.push(data);
      });
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        contentType: response.headers['content-type'] || null,
        body: Buffer.concat(chunks)
      }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}
