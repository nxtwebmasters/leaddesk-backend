// ai_generated_code: two-tenant API test harness. It must be imported before any application module.
import crypto from 'crypto';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error('TEST_DATABASE_URL is required to run the API tests.');
}
if (!new URL(testDatabaseUrl).pathname.toLowerCase().includes('test')) {
  throw new Error('Refusing to run: the TEST_DATABASE_URL database name must contain "test".');
}

process.env.NODE_ENV = 'test';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_LOCAL_PATH = path.join(os.tmpdir(), 'nxt-api-tests');
process.env.DATABASE_URL = testDatabaseUrl;
process.env.JWT_ACCESS_SECRET = 'test_access_secret_0123456789abcdef0123456789';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_0123456789abcdef012345678';
process.env.ENCRYPTION_MASTER_KEY = 'test_encryption_key_0123456789abcdef0123456789';

import type { OrgRole } from '@prisma/client';

/* eslint-disable @typescript-eslint/no-require-imports */
const { createApp } = require('../../app') as typeof import('../../app');
export const { prisma } = require('../../common/prisma') as typeof import('../../common/prisma');
const { TokenService } =
  require('../../modules/auth/token.service') as typeof import('../../modules/auth/token.service');

export interface TestUser {
  id: string;
  email: string;
  token: string;
}

export interface TestTenant {
  orgId: string;
  owner: TestUser;
}

export interface ApiResponse {
  status: number;
  body: any;
  text: string;
  headers: Headers;
}

let server: http.Server | undefined;
let baseUrl = '';

export async function startApi(): Promise<void> {
  server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server!.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function stopApi(): Promise<void> {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  await prisma.$disconnect();
}

export async function createUser(label: string, domain = 'example.test'): Promise<TestUser> {
  const email = `${label}-${crypto.randomBytes(5).toString('hex')}@${domain}`;
  const user = await prisma.user.create({
    data: { email, displayName: label, passwordHash: 'not-a-usable-hash', emailVerifiedAt: new Date() },
  });
  return {
    id: user.id,
    email,
    token: TokenService.signAccessToken({ userId: user.id, email }),
  };
}

export async function addMember(orgId: string, user: TestUser, role: OrgRole): Promise<string> {
  const membership = await prisma.orgMembership.create({ data: { orgId, userId: user.id, role } });
  return membership.id;
}

export async function createTenant(label: string): Promise<TestTenant> {
  const owner = await createUser(`${label}-owner`);
  const org = await prisma.organization.create({
    data: { name: label, slug: `${label}-${crypto.randomBytes(5).toString('hex')}` },
  });
  await addMember(org.id, owner, 'OWNER');
  return { orgId: org.id, owner };
}

export async function api(
  method: string,
  path: string,
  options: { user?: TestUser; orgId?: string; body?: unknown; rawBody?: Buffer; headers?: Record<string, string> } = {}
): Promise<ApiResponse> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      // Rate limits are per client address, so each test request comes from its own
      'x-forwarded-for': crypto.randomBytes(4).join('.'),
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.user ? { Authorization: `Bearer ${options.user.token}` } : {}),
      ...(options.orgId ? { 'x-org-id': options.orgId } : {}),
      ...options.headers,
    },
    body: options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Non-JSON responses are asserted through `text`
  }
  return { status: res.status, body, text, headers: res.headers };
}
