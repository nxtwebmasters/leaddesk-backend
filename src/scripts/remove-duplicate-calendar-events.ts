// Finds events that earlier versions added more than once to connected Google and Microsoft calendars.
// Lists them by default. Add --apply to delete the extra copies.
// Run: node dist/scripts/remove-duplicate-calendar-events.js [--apply]
import { prisma } from '../common/prisma';
import { CalendarOAuthService } from '../modules/calendar/calendar-oauth.service';

async function main() {
  const apply = process.argv.includes('--apply');
  const connections = await prisma.calendarConnection.findMany({
    where: { needsReconnect: false },
    select: { userId: true, orgId: true, provider: true, accountEmail: true },
  });
  let extra = 0;
  for (const conn of connections) {
    const label = `${conn.provider} ${conn.accountEmail || conn.userId}`;
    try {
      const groups = await CalendarOAuthService.removeDuplicateCopies(
        conn.userId,
        conn.orgId,
        conn.provider as 'GOOGLE' | 'MICROSOFT',
        apply
      );
      for (const group of groups) {
        extra += group.extra;
        console.log(
          `${label}: "${group.title}" at ${group.startAt.toISOString()}, ${group.extra} extra${apply ? `, ${group.removed} removed` : ''}`
        );
      }
    } catch (err: any) {
      console.error(`${label}: could not be checked: ${err.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`${connections.length} calendar(s) checked, ${extra} extra event(s) found.`);
  if (extra > 0 && !apply) console.log('Nothing was deleted. Run again with --apply to delete the extra copies.');
}

main()
  .catch((err) => {
    console.error('Check failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
