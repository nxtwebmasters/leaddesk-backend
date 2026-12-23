import { Request, Response } from 'express';
import { sendSuccess, sendError } from '../../common/response';
import { NotificationsService } from './notifications.service';
import { notificationSseHub } from './notifications.sse';
import {
  SubscribePushBodySchema,
  UnsubscribePushBodySchema,
  RenameDeviceBodySchema,
  UpdateNotificationPreferencesSchema,
  TestNotificationBodySchema,
} from './notifications.types';

function parseNotificationPageValue(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof raw === 'string' ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export class NotificationsController {
  public static async getPublicKey(_req: Request, res: Response) {
    try {
      const key = NotificationsService.getVapidPublicKey();
      return sendSuccess(res, { publicKey: key });
    } catch (error: any) {
      console.error('Error getting VAPID key:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve public key', 500);
    }
  }

  public static stream(req: Request, res: Response) {
    const userId = req.user!.userId;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    const unsubscribe = notificationSseHub.subscribe(userId, res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
        unsubscribe();
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  }

  public static async subscribe(req: Request, res: Response) {
    try {
      const parsed = SubscribePushBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid push subscription', 400, parsed.error.format());
      }

      const userId = req.user!.userId;
      const device = await NotificationsService.saveSubscription(userId, parsed.data);
      return sendSuccess(res, { subscribed: true, deviceId: device.id, deviceName: device.deviceName }, undefined, 201);
    } catch (error: any) {
      console.error('Error saving push subscription:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to save subscription', 500);
    }
  }

  public static async unsubscribe(req: Request, res: Response) {
    try {
      const parsed = UnsubscribePushBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid endpoint', 400, parsed.error.format());
      }

      const userId = req.user!.userId;
      await NotificationsService.removeSubscription(userId, parsed.data.endpoint);
      return sendSuccess(res, { unsubscribed: true });
    } catch (error: any) {
      console.error('Error removing push subscription:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to remove subscription', 500);
    }
  }

  public static async listDevices(req: Request, res: Response) {
    try {
      const devices = await NotificationsService.listDevices(req.user!.userId);
      return sendSuccess(res, devices);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_SERVER_ERROR', error.message || 'Failed to list devices', 500);
    }
  }

  public static async renameDevice(req: Request, res: Response) {
    const parsed = RenameDeviceBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid device name', 400);
    }
    try {
      const updated = await NotificationsService.renameDevice(
        req.user!.userId,
        req.params.id,
        parsed.data.deviceName
      );
      return sendSuccess(res, updated);
    } catch (error: any) {
      return sendError(res, 'NOT_FOUND', error.message || 'Device not found', 404);
    }
  }

  public static async deleteDevice(req: Request, res: Response) {
    try {
      await NotificationsService.deleteDevice(req.user!.userId, req.params.id);
      return sendSuccess(res, { deleted: true });
    } catch (error: any) {
      return sendError(res, 'NOT_FOUND', error.message || 'Device not found', 404);
    }
  }

  public static async testDevice(req: Request, res: Response) {
    try {
      const result = await NotificationsService.sendTestToDevice(req.user!.userId, req.params.id);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Device test push failed', 400);
    }
  }

  public static async getPairingQr(req: Request, res: Response) {
    try {
      const hostUrl = `${req.protocol}://${req.get('host')}`;
      const qr = await NotificationsService.getDevicePairingQr(hostUrl);
      return sendSuccess(res, qr);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_SERVER_ERROR', error.message || 'Failed to generate pairing QR', 500);
    }
  }

  public static async getPreferences(req: Request, res: Response) {
    try {
      const prefs = await NotificationsService.getPreferences(req.user!.userId);
      return sendSuccess(res, prefs);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_SERVER_ERROR', error.message || 'Failed to load preferences', 500);
    }
  }

  public static async updatePreferences(req: Request, res: Response) {
    const parsed = UpdateNotificationPreferencesSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parsed.error.errors[0]?.message || 'Invalid notification preferences',
        400,
        parsed.error.format()
      );
    }

    try {
      const updated = await NotificationsService.updatePreferences(req.user!.userId, parsed.data);
      return sendSuccess(res, updated);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to update preferences', 400);
    }
  }

  public static async getLogs(req: Request, res: Response) {
    try {
      const logs = await NotificationsService.getDeliveryLogs(req.user!.userId);
      return sendSuccess(res, logs);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_SERVER_ERROR', error.message || 'Failed to load logs', 500);
    }
  }

  public static async list(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const unreadOnly = req.query['unreadOnly'] === 'true';
      const limit = parseNotificationPageValue(req.query['limit'], 10, 1, 50);
      const offset = parseNotificationPageValue(req.query['offset'], 0, 0, Number.MAX_SAFE_INTEGER);
      const page = await NotificationsService.getUserNotifications(userId, { unreadOnly, limit, offset });
      return sendSuccess(res, page.items, {
        total: page.total,
        unreadCount: page.unreadCount,
        hasMore: page.hasMore,
        limit,
        offset,
      });
    } catch (error: any) {
      console.error('Error retrieving notifications:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve notifications', 500);
    }
  }

  public static async markRead(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      await NotificationsService.markAsRead(userId, req.params.id);
      return sendSuccess(res, { marked: true });
    } catch (error: any) {
      console.error('Error marking notification read:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to mark notification read', 500);
    }
  }

  public static async markAllRead(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      await NotificationsService.markAllAsRead(userId);
      return sendSuccess(res, { markedAll: true });
    } catch (error: any) {
      console.error('Error marking all notifications read:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to mark all notifications read', 500);
    }
  }

  public static async sendTest(req: Request, res: Response) {
    try {
      const parsed = TestNotificationBodySchema.safeParse(req.body || {});
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid test payload', 400);
      }

      const userId = req.user!.userId;
      const channel = parsed.data.channel;
      const notification = await NotificationsService.sendToUser(userId, {
        title: parsed.data.title || `🔔 Nxt Work Suite Test Alert (${channel})`,
        body:
          parsed.data.body ||
          `Omnichannel test alert dispatched via ${channel} at ${new Date().toLocaleTimeString()}.`,
        type: 'GENERAL',
        actionUrl: '/settings',
        urgent: true,
        forceChannels: channel === 'ALL' ? ['ALL'] : [channel],
      });
      return sendSuccess(res, notification);
    } catch (error: any) {
      console.error('Error sending test notification:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', error.message || 'Failed to send test alert', 500);
    }
  }
}
