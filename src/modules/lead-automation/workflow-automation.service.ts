// ai_generated_code: Smart delegation and SLA escalation rules with draft-vs-autopilot execution
import { prisma } from '../../common/prisma';
import { NotificationsService } from '../notifications/notifications.service';
import { TasksService } from '../tasks/tasks.service';
import { AutomationExecutionLog, AutomationRule } from '@prisma/client';
import { z } from 'zod';

const ruleSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1, 'Enter a rule name').max(120),
  triggerType: z.enum(['DELEGATED_OVERDUE', 'FOLLOWUP_DUE', 'PR_STALLED', 'MEETING_ACTION_CREATED']),
  conditionsJson: z.record(z.any()).optional(),
  actionType: z.enum(['SEND_NUDGE', 'ESCALATE_LEAD', 'CREATE_FOLLOWUP', 'SYNC_TICKET']),
  actionConfigJson: z.record(z.any()).optional(),
  autopilot: z.boolean().optional(),
  isEnabled: z.boolean().optional(),
});

function actionUrlFor(log: Pick<AutomationExecutionLog, 'targetEntityType' | 'targetEntityId'>): string {
  if (log.targetEntityType === 'PR') return `/integrations/pr-reviews/${log.targetEntityId}`;
  if (log.targetEntityType === 'FOLLOWUP') return '/followups';
  if (log.targetEntityType === 'MEETING_ACTION') return '/meetings';
  return '/tasks';
}

export class WorkflowAutomationService {
  public static async listRules(orgId: string) {
    return prisma.automationRule.findMany({
      where: { orgId },
      orderBy: { createdAt: 'desc' },
    });
  }

  public static async upsertRule(orgId: string, userId: string, body: unknown) {
    const parsed = ruleSchema.safeParse(body);
    if (!parsed.success) throw new Error(parsed.error.errors[0]?.message || 'Invalid automation rule');
    const input = parsed.data;
    if (input.id) {
      const existing = await prisma.automationRule.findFirst({
        where: { id: input.id, orgId },
      });
      if (!existing) {
        throw new Error('Automation rule not found');
      }
      return prisma.automationRule.update({
        where: { id: input.id },
        data: {
          name: input.name,
          triggerType: input.triggerType,
          conditionsJson: input.conditionsJson || {},
          actionType: input.actionType,
          actionConfigJson: input.actionConfigJson || {},
          autopilot: Boolean(input.autopilot),
          isEnabled: input.isEnabled !== false,
        },
      });
    }
    return prisma.automationRule.create({
      data: {
        orgId,
        userId,
        name: input.name,
        triggerType: input.triggerType,
        conditionsJson: input.conditionsJson || {},
        actionType: input.actionType,
        actionConfigJson: input.actionConfigJson || {},
        autopilot: Boolean(input.autopilot),
        isEnabled: input.isEnabled !== false,
      },
    });
  }

  public static async deleteRule(orgId: string, id: string): Promise<boolean> {
    const deleted = await prisma.automationRule.deleteMany({ where: { id, orgId } });
    return deleted.count > 0;
  }

  public static async dismissDraft(orgId: string, id: string): Promise<boolean> {
    const dismissed = await prisma.automationExecutionLog.updateMany({
      where: { id, orgId, status: 'DRAFT' },
      data: { status: 'DISMISSED' },
    });
    return dismissed.count > 0;
  }

  public static async listDrafts(orgId: string) {
    return prisma.automationExecutionLog.findMany({
      where: { orgId, status: 'DRAFT' },
      orderBy: { executedAt: 'desc' },
      take: 50,
    });
  }

  public static async approveDraft(orgId: string, logId: string) {
    const log = await prisma.automationExecutionLog.findFirst({ where: { id: logId, orgId } });
    if (!log) throw new Error('Automation draft not found');
    // Claim the draft, so two approvals cannot run it twice
    const claimed = await prisma.automationExecutionLog.updateMany({
      where: { id: log.id, status: 'DRAFT' },
      data: { status: 'APPROVED' },
    });
    if (claimed.count === 0) throw new Error('This draft was already handled.');
    return this.runLog(log);
  }

  public static async sweep() {
    const rules = await prisma.automationRule.findMany({ where: { isEnabled: true } });
    for (const rule of rules) {
      await this.evaluateRule(rule).catch((err) => console.error(`Automation rule ${rule.id} failed:`, err));
    }
  }

  public static async onMeetingActionCreated(orgId: string, actionId: string) {
    const rules = await prisma.automationRule.findMany({
      where: { orgId, isEnabled: true, triggerType: 'MEETING_ACTION_CREATED' },
    });
    for (const rule of rules) {
      await this.queueOrExecute(rule, 'MEETING_ACTION', actionId, 'Meeting action created — sync to tracker?');
    }
  }

  private static async evaluateRule(rule: AutomationRule) {
    const hours = Number((rule.conditionsJson as any)?.hoursOverdue || 24);
    // Records this rule already handled are left out, so older ones cannot block newer ones
    const handled = await prisma.automationExecutionLog.findMany({
      where: { ruleId: rule.id },
      select: { targetEntityId: true },
    });
    const id = { notIn: handled.map((log) => log.targetEntityId) };
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
    if (rule.triggerType === 'DELEGATED_OVERDUE') {
      const tasks = await prisma.task.findMany({
        where: { id, orgId: rule.orgId, type: 'DELEGATED', status: { notIn: ['COMPLETED', 'CANCELLED', 'ARCHIVED'] }, dueAt: { lt: cutoff } },
        take: 20,
      });
      for (const task of tasks) {
        await this.queueOrExecute(rule, 'TASK', task.id, `Delegated task overdue: ${task.title}`);
      }
    }
    if (rule.triggerType === 'FOLLOWUP_DUE') {
      const items = await prisma.followUp.findMany({
        where: { id, orgId: rule.orgId, status: 'OPEN', nextFollowUpAt: { lte: new Date() } },
        take: 20,
      });
      for (const item of items) {
        await this.queueOrExecute(rule, 'FOLLOWUP', item.id, `Follow-up due: ${item.subject}`);
      }
    }
    if (rule.triggerType === 'PR_STALLED') {
      const prs = await prisma.pullRequestWatch.findMany({
        where: { id, orgId: rule.orgId, status: 'OPEN', isStalled: true },
        take: 20,
      });
      for (const pr of prs) {
        await this.queueOrExecute(rule, 'PR', pr.id, `PR awaiting review beyond SLA: ${pr.title}`);
      }
    }
  }

  private static async queueOrExecute(rule: AutomationRule, entityType: string, entityId: string, message: string) {
    const existing = await prisma.automationExecutionLog.findFirst({
      where: { ruleId: rule.id, targetEntityId: entityId },
    });
    if (existing) return;
    const log = await prisma.automationExecutionLog.create({
      data: {
        orgId: rule.orgId,
        ruleId: rule.id,
        targetEntityType: entityType,
        targetEntityId: entityId,
        status: rule.autopilot ? 'APPROVED' : 'DRAFT',
        draftMessage: message,
      },
    });
    if (rule.autopilot) {
      await this.runLog(log);
    }
  }

  private static async runLog(log: AutomationExecutionLog) {
    try {
      await this.executeLog(log);
    } catch (err: any) {
      await prisma.automationExecutionLog.update({
        where: { id: log.id },
        data: { status: 'FAILED', resultJson: { error: err?.message || 'Unknown error' } },
      });
      throw err;
    }
    return prisma.automationExecutionLog.update({ where: { id: log.id }, data: { status: 'EXECUTED' } });
  }

  private static async executeLog(log: AutomationExecutionLog) {
    const rule = await prisma.automationRule.findUnique({ where: { id: log.ruleId } });
    if (!rule) return;
    if (rule.actionType === 'CREATE_FOLLOWUP' && log.targetEntityType === 'TASK') {
      const task = await prisma.task.findFirst({ where: { id: log.targetEntityId, orgId: rule.orgId } });
      if (task) {
        await prisma.followUp.create({
          data: {
            userId: rule.userId,
            orgId: rule.orgId,
            subject: `Follow up: ${task.title}`,
            contactName: task.assigneeName || 'Assignee',
            nextFollowUpAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
            status: 'OPEN',
          },
        });
      }
    }
    if (rule.actionType === 'SEND_NUDGE' && log.targetEntityType === 'TASK') {
      const task = await prisma.task.findFirst({ where: { id: log.targetEntityId, orgId: rule.orgId } });
      if (task && !(await TasksService.nudgeAssignee(task))) {
        throw new Error('The task has no assignee who can be reached, or email is not set up.');
      }
    }
    if (rule.actionType === 'ESCALATE_LEAD' && log.targetEntityType === 'TASK') {
      await prisma.task.updateMany({
        where: { id: log.targetEntityId, orgId: rule.orgId },
        data: { priority: 'URGENT' },
      });
    }
    await NotificationsService.sendToUser(rule.userId, {
      title: rule.name,
      body: log.draftMessage || 'Automation executed',
      type: 'GENERAL',
      actionUrl: actionUrlFor(log),
    });
  }

  // ai_generated_code: 1-click sync of a meeting action into a task and optional follow-up
  public static async syncMeetingAction(orgId: string, userId: string, actionId: string, target: string) {
    const action = await prisma.meetingAction.findFirst({
      where: { id: actionId, meeting: { orgId, userId } },
    });
    if (!action) throw new Error('Meeting action not found');
    // Shares the conversion used by the meetings screen, so an action never gets a second task
    const { MeetingsService } = await import('../meetings/meetings.service');
    const converted = await MeetingsService.convertActionToTask(userId, action.meetingId, actionId, orgId);
    if (!converted) throw new Error('Meeting action not found');
    const task = converted.task;
    if (converted.alreadyConverted) return { taskId: task.id, target };
    if (target === 'FOLLOWUP' || target === 'JIRA' || target === 'LINEAR') {
      await prisma.followUp.create({
        data: {
          userId,
          orgId,
          subject: action.title,
          contactName: action.ownerName || 'Owner',
          nextFollowUpAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          status: 'OPEN',
          meetingId: action.meetingId,
          taskId: task.id,
        },
      });
    }
    await this.onMeetingActionCreated(orgId, actionId);
    return { taskId: task.id, target };
  }
}
