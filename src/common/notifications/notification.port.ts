import { Logger } from '@nestjs/common';

export const NOTIFICATION_PORT = Symbol('NOTIFICATION_PORT');

export interface SendNotificationParams {
  userId: string;
  title: string;
  body: string;
  idempotencyKey?: string;
}

/** Abstração de notificação ao usuário final, com entrega em fila em produção. */
export interface NotificationPort {
  send(params: SendNotificationParams): Promise<void>;
}

// Event delivery is best effort and must never change a committed financial result.
export async function notifyBestEffort(port: NotificationPort, params: SendNotificationParams): Promise<void> {
  try {
    await port.send(params);
  } catch {
    new Logger('NotificationPort').warn('Falha ao enfileirar notificação de evento confirmado');
  }
}
