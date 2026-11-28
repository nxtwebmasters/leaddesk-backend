import { Response } from 'express';

class NotificationSseHub {
  private clients = new Map<string, Set<Response>>();

  public subscribe(userId: string, res: Response): () => void {
    let userSet = this.clients.get(userId);
    if (!userSet) {
      userSet = new Set<Response>();
      this.clients.set(userId, userSet);
    }
    userSet.add(res);

    return () => {
      const set = this.clients.get(userId);
      if (set) {
        set.delete(res);
        if (set.size === 0) {
          this.clients.delete(userId);
        }
      }
    };
  }

  public emit(userId: string, event: string, data: unknown): void {
    const set = this.clients.get(userId);
    if (!set || set.size === 0) return;

    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of set) {
      try {
        res.write(frame);
      } catch {
        set.delete(res);
      }
    }
  }
}

export const notificationSseHub = new NotificationSseHub();
