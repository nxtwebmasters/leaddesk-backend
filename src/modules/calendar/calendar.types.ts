import { z } from 'zod';

export const CalendarEventsQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  types: z.string().optional(), // comma-separated: MEETING,TASK,FOLLOW_UP,PERSONAL
});

export type CalendarEventsQuery = z.infer<typeof CalendarEventsQuerySchema>;

export const RescheduleEventInputSchema = z.object({
  entityType: z.enum(['MEETING', 'TASK', 'FOLLOW_UP', 'PERSONAL']),
  entityId: z.string().uuid(),
  newDate: z.coerce.date(),
});

export type RescheduleEventInput = z.infer<typeof RescheduleEventInputSchema>;

export const CreateCalendarEventSchema = z.object({
  title: z.string().trim().min(1, 'Event title is required').max(180),
  description: z.string().trim().optional().nullable(),
  eventType: z.enum(['MEETING', 'PERSONAL', 'TASK', 'REMINDER', 'OTHER']).default('PERSONAL'),
  startAt: z.coerce.date(),
  endAt: z.coerce.date().optional().nullable(),
  allDay: z.boolean().default(false),
  sourceUrl: z.string().trim().optional().nullable(),
  orgId: z.string().uuid().optional().nullable(),
});

export type CreateCalendarEventInput = z.infer<typeof CreateCalendarEventSchema>;

export const ImportIcsFeedSchema = z.object({
  icsUrl: z.string().trim().url('Please enter a valid http/https .ics feed URL').optional(),
});

export interface UnifiedCalendarEvent {
  id: string;
  type: 'MEETING' | 'TASK' | 'FOLLOW_UP' | 'PERSONAL';
  title: string;
  startAt: Date;
  endAt?: Date | null;
  status: string;
  allDay?: boolean;
  priority?: string | null;
  assigneeName?: string | null;
  contactName?: string | null;
  location?: string | null;
  meetingUrl?: string | null;
  description?: string | null;
  sourceSystem?: string | null;
}
