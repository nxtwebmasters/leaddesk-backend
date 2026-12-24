// ai_generated_code: Zero-AWS S3-compatible (MinIO/Ceph/Garage) storage provider using pure Node crypto SigV4 + native fetch
import crypto from 'crypto';
import fs from 'fs';
import { Readable } from 'stream';
import { StorageProvider, SavedFileResult, StoredStreamResult } from './storage.interface';
import { env } from '../../../config/env';

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export class MinioS3StorageProvider implements StorageProvider {
  private endpoint: string;
  private bucket: string;
  private region: string;
  private accessKey: string;
  private secretKey: string;

  constructor() {
    this.endpoint = (env.STORAGE_MINIO_ENDPOINT || '').replace(/\/$/, '');
    this.bucket = env.STORAGE_MINIO_BUCKET || 'leaddesk';
    this.region = env.STORAGE_MINIO_REGION || 'us-east-1';
    this.accessKey = env.STORAGE_MINIO_ACCESS_KEY || '';
    this.secretKey = env.STORAGE_MINIO_SECRET_KEY || '';

    if (!this.endpoint || !this.accessKey || !this.secretKey) {
      throw new Error(
        'STORAGE_DRIVER=minio requires STORAGE_MINIO_ENDPOINT, STORAGE_MINIO_ACCESS_KEY, and STORAGE_MINIO_SECRET_KEY.'
      );
    }
  }

  // ai_generated_code: Compute SigV4 authorization headers for any self-hosted S3-compatible endpoint
  private signRequest(method: string, objectKey: string, payloadHash: string, extraHeaders: Record<string, string> = {}) {
    const cleanKey = objectKey.replace(/^\/+/, '');
    const url = new URL(`${this.endpoint}/${this.bucket}/${cleanKey}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);

    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...extraHeaders,
    };

    const sortedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = sortedHeaderNames.map((k) => `${k}:${headers[k].trim()}\n`).join('');
    const signedHeaders = sortedHeaderNames.join(';');
    const canonicalRequest = [
      method,
      url.pathname,
      url.searchParams.toString(),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    return { url: url.toString(), headers };
  }

  public async save(file: Express.Multer.File, keyPrefix: string = 'general'): Promise<SavedFileResult> {
    const randomHex = crypto.randomBytes(8).toString('hex');
    const sanitizedName = (file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
    const storageKey = `${keyPrefix.replace(/^\/+|\/+$/g, '')}/${Date.now()}-${randomHex}-${sanitizedName}`;

    let buffer: Buffer;
    if (file.buffer) {
      buffer = file.buffer;
    } else if (file.path) {
      buffer = await fs.promises.readFile(file.path);
      await fs.promises.unlink(file.path).catch(() => {});
    } else {
      throw new Error('No file buffer or file path was provided for storage');
    }

    const payloadHash = sha256Hex(buffer);
    const { url, headers } = this.signRequest('PUT', storageKey, payloadHash, {
      'content-type': file.mimetype || 'application/octet-stream',
    });

    const res = await fetch(url, { method: 'PUT', headers, body: buffer });
    if (!res.ok) {
      throw new Error(`MinIO object upload failed (HTTP ${res.status})`);
    }

    return { storageKey, sizeBytes: buffer.length };
  }

  public async getStream(storageKey: string): Promise<StoredStreamResult> {
    const payloadHash = sha256Hex('');
    const { url, headers } = this.signRequest('GET', storageKey, payloadHash);
    const res = await fetch(url, { method: 'GET', headers });
    if (!res.ok) {
      throw new Error(`Object not found in MinIO storage (HTTP ${res.status})`);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    return {
      stream: Readable.from(buf),
      sizeBytes: buf.length,
    };
  }

  public async delete(storageKey: string): Promise<void> {
    const payloadHash = sha256Hex('');
    const { url, headers } = this.signRequest('DELETE', storageKey, payloadHash);
    const res = await fetch(url, { method: 'DELETE', headers });
    if (!res.ok && res.status !== 404) throw new Error(`MinIO object removal failed (HTTP ${res.status})`);
  }

  public async exists(storageKey: string): Promise<boolean> {
    const payloadHash = sha256Hex('');
    const { url, headers } = this.signRequest('HEAD', storageKey, payloadHash);
    const res = await fetch(url, { method: 'HEAD', headers });
    return res.ok;
  }
}
