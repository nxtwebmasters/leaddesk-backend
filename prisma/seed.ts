import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import { backfillTenants } from './backfill-tenants';
import { backfillAiProviderDefaults } from './backfill-ai-provider-defaults';
import { backfillPrFollowUpLinks } from './backfill-pr-followup-links';
import { backfillOrgSegregation } from './backfill-org-segregation';

dotenv.config();

const prisma = new PrismaClient();

const DEV_DEFAULT_PASSWORD = 'ChangeMeImmediately123!';

// ai_generated_code: production must never create an account with the publicly known default password
function resolveSeedPassword(variable: string): string {
  const value = process.env[variable];
  if (process.env.NODE_ENV === 'production' && (!value || value === DEV_DEFAULT_PASSWORD)) {
    throw new Error(`${variable} must be set to a unique value before the first production start.`);
  }
  return value || DEV_DEFAULT_PASSWORD;
}

async function main() {
  const email = (process.env.INITIAL_OWNER_EMAIL || 'lead@example.com').toLowerCase().trim();
  const displayName = process.env.INITIAL_OWNER_NAME || 'Team Lead';
  const timezone = process.env.INITIAL_OWNER_TIMEZONE || 'Asia/Karachi';

  console.log(`🌱 Checking initial owner seed for: ${email}...`);

  const existingUser = await prisma.user.findUnique({
    where: { email },
  });

  if (existingUser) {
    console.log(`ℹ️  Owner ${email} already exists. Skipping seed creation.`);
  } else {
    console.log(`✨ Creating initial owner account...`);
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(resolveSeedPassword('INITIAL_OWNER_PASSWORD'), salt);

    await prisma.user.create({
      data: {
        email,
        passwordHash,
        displayName,
        timezone,
        emailVerifiedAt: new Date(),
      },
    });
    console.log(`✅ Seed completed successfully for owner: ${email}`);
  }

  const superAdminEmail = (process.env.INITIAL_SUPER_ADMIN_EMAIL || 'platform@example.com').toLowerCase().trim();
  const superAdminName = process.env.INITIAL_SUPER_ADMIN_NAME || 'Platform Super Admin';

  if (superAdminEmail === email) {
    console.log('ℹ️  Super admin email matches the bootstrap tenant owner. Skipping dedicated super-admin seed.');
  } else {
    const existingSuperAdmin = await prisma.user.findUnique({ where: { email: superAdminEmail } });
    if (existingSuperAdmin) {
      if (existingSuperAdmin.platformRole !== 'SUPER_ADMIN') {
        await prisma.user.update({
          where: { id: existingSuperAdmin.id },
          data: { platformRole: 'SUPER_ADMIN' },
        });
      }
      console.log(`ℹ️  Super admin ${superAdminEmail} already exists. Skipping seed creation.`);
    } else {
      const salt = await bcrypt.genSalt(10);
      const passwordHash = await bcrypt.hash(resolveSeedPassword('INITIAL_SUPER_ADMIN_PASSWORD'), salt);
      await prisma.user.create({
        data: {
          email: superAdminEmail,
          passwordHash,
          displayName: superAdminName,
          timezone,
          platformRole: 'SUPER_ADMIN',
          emailVerifiedAt: new Date(),
        },
      });
      console.log(`✅ Seed completed successfully for super admin: ${superAdminEmail}`);
    }
  }

  await prisma.platformSettings.upsert({
    where: { singletonKey: 'platform' },
    update: {},
    create: { singletonKey: 'platform' },
  });

  await backfillTenants(prisma);
  await backfillAiProviderDefaults(prisma);
  await backfillPrFollowUpLinks(prisma);
  await backfillOrgSegregation(prisma);
}

main()
  .catch((e) => {
    console.error('❌ Seeding error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
