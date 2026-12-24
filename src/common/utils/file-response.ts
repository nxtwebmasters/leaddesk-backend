// ai_generated_code: sends a stored file without letting its content run as a page of this site
import { Response } from 'express';
import { Readable, pipeline } from 'stream';

const INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'application/pdf',
  'text/plain',
  'video/mp4',
  'video/webm',
]);

export function contentDisposition(type: 'inline' | 'attachment', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\%;]/g, '_');
  const encoded = encodeURIComponent(Buffer.from(fileName).toString()).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function sendFile(
  res: Response,
  file: { stream: Readable; fileName: string; mimeType?: string | null; sizeBytes: number },
  inline: boolean
): void {
  const mimeType = (file.mimeType || '').split(';')[0].trim().toLowerCase();
  const safeType = INLINE_TYPES.has(mimeType);
  // Other types, such as HTML and SVG, can contain scripts and are only offered as a download
  res.setHeader('Content-Type', safeType ? (mimeType === 'text/plain' ? 'text/plain; charset=utf-8' : mimeType) : 'application/octet-stream');
  res.setHeader('Content-Disposition', contentDisposition(inline && safeType ? 'inline' : 'attachment', file.fileName));
  res.setHeader('Content-Length', String(file.sizeBytes));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=600');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; img-src 'self'; media-src 'self'; object-src 'self'; style-src 'unsafe-inline'"
  );
  pipeline(file.stream, res, (err: NodeJS.ErrnoException | null) => {
    // The browser closing the connection early is normal
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('File could not be sent:', err.message);
  });
}
