// ai_generated_code: Smart delegation and SLA escalation rules with draft-vs-autopilot execution
import { prisma } from '../../common/prisma';
import { NotificationsService } from '../notifications/notifications.service';

export class WorkflowAutomationService {
  public static async listRules(orgId: string) {
    return prisma.automationRule.findMany({
      where: { orgId },
      orderBy: { createdAt: 'desc' },
    });
  }

  public static async upsertRule(orgId: string, userId: string, input: any) {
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
    await this.executeLog(log);
    return prisma.automationExecutionLog.update({
      where: { id: log.id },
      data: { status: 'EXECUTED' },
    });
  }

  public static async sweep() {
    const rules = await prisma.automationRule.findMany({ where: { isEnabled: true } });
    for (const rule of rules) {
      await this.evaluateRule(rule).catch(() => {});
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

  private static async evaluateRule(rule: any) {
    const hours = Number(rule.conditionsJson?.hoursOverdue || 24);
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
    if (rule.triggerType === 'DELEGATED_OVERDUE') {
      const tasks = await prisma.task.findMany({
        where: { orgId: rule.orgId, type: 'DELEGATED', status: { notIn: ['COMPLETED', 'CANCELLED'] }, dueAt: { lt: cutoff } },
        take: 20,
      });
      for (const task of tasks) {
        await this.queueOrExecute(rule, 'TASK', task.id, `Delegated task overdue: ${task.title}`);
      }
    }
    if (rule.triggerType === 'FOLLOWUP_DUE') {
      const items = await prisma.followUp.findMany({
        where: { orgId: rule.orgId, status: 'OPEN', nextFollowUpAt: { lte: new Date() } },
        take: 20,
      });
      for (const item of items) {
        await this.queueOrExecute(rule, 'FOLLOWUP', item.id, `Follow-up due: ${item.subject}`);
      }
    }
    if (rule.triggerType === 'PR_STALLED') {
      const prs = await prisma.pullRequestWatch.findMany({
        where: { orgId: rule.orgId, status: 'OPEN', isStalled: true },
        take: 20,
      });
      for (const pr of prs) {
        await this.queueOrExecute(rule, 'PR', pr.id, `PR awaiting review beyond SLA: ${pr.title}`);
      }
    }
  }

  private static async queueOrExecute(rule: any, entityType: string, entityId: string, message: string) {
    const existing = await prisma.automationExecutionLog.findFirst({
      where: { ruleId: rule.id, targetEntityId: entityId, status: { in: ['DRAFT', 'EXECUTED'] } },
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
      await this.executeLog(log);
      await prisma.automationExecutionLog.update({ where: { id: log.id }, data: { status: 'EXECUTED' } });
    }
  }

  private static async executeLog(log: { orgId: string; ruleId: string; targetEntityType: string; targetEntityId: string; draftMessage: string | null }) {
    const rule = await prisma.automationRule.findUnique({ where: { id: log.ruleId } });
    if (!rule) return;
    if (rule.actionType === 'CREATE_FOLLOWUP' && log.targetEntityType === 'TASK') {
      const task = await prisma.task.findUnique({ where: { id: log.targetEntityId } });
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
      actionUrl: '/tasks',
    });
  }

  // ai_generated_code: 1-click sync of a meeting action into a task and optional follow-up
  public static async syncMeetingAction(orgId: string, userId: string, actionId: string, target: string) {
    const action = await prisma.meetingAction.findFirst({
      where: { id: actionId, meeting: { orgId } },
      include: { meeting: true },
    });
    if (!action) throw new Error('Meeting action not found');
    const task = await prisma.task.create({
      data: {
        userId,
        orgId,
        title: action.title,
        assigneeName: action.ownerName || null,
        type: 'DELEGATED',
        status: 'PLANNED',
        sourceSystem: 'MEETING',
      },
    });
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
