import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import { backfillTenants } from './backfill-tenants';
import { backfillAiProviderDefaults } from './backfill-ai-provider-defaults';
import { backfillPrFollowUpLinks } from './backfill-pr-followup-links';
import { backfillOrgSegregation } from './backfill-org-segregation';

dotenv.config();

const prisma = new PrismaClient();

async function main() {
  const email = (process.env.INITIAL_OWNER_EMAIL || 'lead@example.com').toLowerCase().trim();
  const password = process.env.INITIAL_OWNER_PASSWORD || 'ChangeMeImmediately123!';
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
    const passwordHash = await bcrypt.hash(password, salt);

    await prisma.user.create({
      data: {
        email,
        passwordHash,
        displayName,
        timezone,
      },
    });
    console.log(`✅ Seed completed successfully for owner: ${email}`);
  }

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
