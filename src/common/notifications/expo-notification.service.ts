import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationPort, SendNotificationParams } from './notification.port';

export const PUSH_QUEUE = 'user-push-notifications';
const RECEIPT_DELAY_MS = 15 * 60 * 1000;
const EXPO_URL = 'https://exp.host/--/api/v2/push';
const TOKEN_PATTERN = /^(ExpoPushToken|ExponentPushToken)\[[^\]]+\]$/;

type ReceiptJob = { ticketId: string; deviceId: string; registeredAt: string };
type ExpoResult = { status: 'ok' | 'error'; id?: string; details?: { error?: string } };

@Injectable()
export class QueuedNotificationAdapter implements NotificationPort {
  constructor(@InjectQueue(PUSH_QUEUE) private readonly queue: Queue) {}

  async send(params: SendNotificationParams): Promise<void> {
    await this.queue.add('send', params, {
      ...(params.idempotencyKey ? { jobId: params.idempotencyKey, removeOnComplete: { age: 172800 } } : {}),
      attempts: 4,
      backoff: { type: 'exponential', delay: 5000 },
    });
  }
}

@Processor(PUSH_QUEUE, { concurrency: 2, limiter: { max: 10, duration: 1000 } })
export class ExpoNotificationProcessor extends WorkerHost {
  private readonly logger = new Logger(ExpoNotificationProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(PUSH_QUEUE) private readonly queue: Queue,
  ) { super(); }

  async process(job: Job<SendNotificationParams | ReceiptJob>): Promise<void> {
    if (job.name === 'receipt') {
      await this.checkReceipt(job.data as ReceiptJob);
      return;
    }
    await this.send(job.data as SendNotificationParams);
  }

  private async request<T>(endpoint: string, body: object): Promise<T> {
    const accessToken = process.env.EXPO_ACCESS_TOKEN;
    const response = await fetch(EXPO_URL + endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Expo Push HTTP ${response.status}`);
    const result = await response.json() as { data?: T };
    if (!result.data) throw new Error('Resposta inválida do Expo Push');
    return result.data;
  }

  private async send(params: SendNotificationParams): Promise<void> {
    const devices = await this.prisma.device.findMany({
      where: {
        userId: params.userId,
        user: { status: 'ACTIVE', notificationsEnabled: true },
        pushToken: { not: null },
      },
      select: { id: true, pushToken: true, updatedAt: true, fingerprint: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });

    const seen = new Set<string>();
    for (const device of devices) {
      const token = device.pushToken;
      if (!token || !TOKEN_PATTERN.test(token) || seen.has(token)) continue;
      seen.add(token);
      // Instalações antigas podiam registrar o mesmo token em várias contas.
      const owner = await this.prisma.device.findFirst({
        where: { pushToken: { not: null }, OR: [{ pushToken: token }, { fingerprint: device.fingerprint }] },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      if (owner?.id !== device.id) continue;

      // O aviso pode aparecer na tela bloqueada. Dados da conta ficam no app.
      const tickets = await this.request<ExpoResult[]>('/send', [{
        to: token,
        title: params.title,
        body: 'Abra o Mr. Coin para conferir as novidades da sua carteira.',
        sound: 'default',
        channelId: 'default',
      }]);
      const ticket = tickets[0];
      if (!ticket) throw new Error('Expo Push não retornou ticket');
      const receipt = { deviceId: device.id, registeredAt: device.updatedAt.toISOString() };
      if (ticket.status === 'error') {
        await this.handleError(ticket, receipt);
      } else if (ticket.id) {
        await this.queue.add('receipt', { ...receipt, ticketId: ticket.id }, {
          delay: RECEIPT_DELAY_MS,
          attempts: 4,
          backoff: { type: 'fixed', delay: RECEIPT_DELAY_MS },
        });
      }
    }
  }

  private async checkReceipt(input: ReceiptJob): Promise<void> {
    const receipts = await this.request<Record<string, ExpoResult>>('/getReceipts', { ids: [input.ticketId] });
    const result = receipts[input.ticketId];
    if (!result) throw new Error('Recibo do Expo Push ainda indisponível');
    if (result.status === 'error') await this.handleError(result, input);
  }

  private async handleError(result: ExpoResult, device: Omit<ReceiptJob, 'ticketId'>): Promise<void> {
    if (result.details?.error === 'DeviceNotRegistered') {
      // Não remova o token caso o aparelho tenha se registrado novamente.
      await this.prisma.device.updateMany({
        where: { id: device.deviceId, updatedAt: new Date(device.registeredAt) },
        data: { pushToken: null },
      });
      return;
    }
    this.logger.warn(`Expo Push recusou uma notificação: ${result.details?.error ?? 'UNKNOWN'}`);
  }
}
