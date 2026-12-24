import { PrismaClient } from '@prisma/client';

declare global {
  // eslint-disable-next-line no-var
  var __prismaClient: PrismaClient | undefined;
}

export const prisma = global.__prismaClient || new PrismaClient();

// ai_generated_code: deleted tasks stay restorable for 30 days, so every task query skips them unless it asks for deletedAt
const TASK_READS = new Set(['findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy', 'updateMany']);
if (!global.__prismaClient) {
  prisma.$use(async (params, next) => {
    if (params.model === 'Task' && TASK_READS.has(params.action)) {
      params.args = params.args || {};
      const where = params.args.where || {};
      if (!('deletedAt' in where)) params.args.where = { ...where, deletedAt: null };
    }
    return next(params);
  });
}

if (process.env.NODE_ENV !== 'production') {
  global.__prismaClient = prisma;
}
