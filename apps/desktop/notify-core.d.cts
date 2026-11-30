export interface NotificationRecord {
  id: string;
  read: boolean;
  taskId?: string;
}
export declare function pickNewNotifications<T extends NotificationRecord>(
  notifications: T[],
  seen: Set<string>,
): T[];
export declare function markAllSeen(
  notifications: NotificationRecord[],
  seen: Set<string>,
): void;
