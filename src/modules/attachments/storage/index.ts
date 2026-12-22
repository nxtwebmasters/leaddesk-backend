import { StorageProvider } from './storage.interface';
import { LocalDiskStorageProvider } from './local-disk.storage';
import { MinioS3StorageProvider } from './minio.storage';
import { env } from '../../../config/env';

let storageInstance: StorageProvider | null = null;

// ai_generated_code: Select local disk or self-hosted MinIO/S3-compatible provider based on STORAGE_DRIVER (zero AWS lock-in)
export function getStorageProvider(): StorageProvider {
  if (!storageInstance) {
    if ((env.STORAGE_DRIVER === 'minio' || env.STORAGE_DRIVER === 's3') && env.STORAGE_MINIO_ENDPOINT) {
      storageInstance = new MinioS3StorageProvider();
    } else {
      storageInstance = new LocalDiskStorageProvider();
    }
  }
  return storageInstance;
}

export * from './storage.interface';
export * from './local-disk.storage';
export * from './minio.storage';
