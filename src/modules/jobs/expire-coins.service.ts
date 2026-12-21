import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { expiringLots, readOrganizationLots } from '../ledger/wallet-lots';
import { NOTIFICATION_PORT, NotificationPort } from '../../common/notifications/notification.port';
import { JobRunRecorderService } from './job-run-recorder.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const REMINDER_DAYS = new Set([5, 15, 30]);

@Injectable()
export class ExpireCoinsService {
  private readonly logger = new Logger(ExpireCoinsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly jobRuns: JobRunRecorderService,
    @Inject(NOTIFICATION_PORT) private readonly notifications: NotificationPort,
  ) {}

  async run(now = new Date(), apply = process.env.COIN_EXPIRATION_ENABLED === 'true'): Promise<void> {
    const job = await this.jobRuns.start('EXPIRE_COINS');
    const organizations = await this.prisma.organization.findMany({ select: { id: true } });
    const issues: string[] = [];
    let expiredCoins = 0;
    let walletsChecked = 0;
    for (const organization of organizations) {
      try {
        const result = await this.prisma.$transaction(async (tx) => {
          // Bloqueia as carteiras em ordem estável durante a reconciliação e as
          // movimentações. Nenhuma escrita direta no saldo ou no ledger.
          if (apply) {
            await tx.$queryRaw`SELECT w.id FROM "Wallet" w JOIN "Membership" m ON m.id = w."membershipId"
              WHERE m."organizationId" = ${organization.id} ORDER BY w.id FOR UPDATE`;
          }
          const wallets = await tx.wallet.findMany({
            where: { membership: { organizationId: organization.id } },
            select: { id: true, version: true, cachedBalance: true, membership: { select: { userId: true } } },
          });
          const history = await readOrganizationLots(tx, organization.id);
          let expired = 0;
          const reminders: { userId: string; walletId: string; batchId: string; days: number }[] = [];
          for (const wallet of wallets) {
            const lots = history.wallets.get(wallet.id);
            const total = [...(lots?.values() ?? [])].reduce((sum, amount) => sum + amount, 0);
            if (total !== wallet.cachedBalance) throw new Error('Saldo dos lotes diverge do saldo da carteira');
            for (const lot of expiringLots(lots, history.batches)) {
              if (lot.expiresAt <= now) {
                expired += lot.amount;
                if (apply) {
                  await this.ledger.post({
                    walletId: wallet.id, batchId: lot.batchId, type: 'EXPIRE',
                    amount: lot.amount, referenceType: 'EXPIRATION', referenceId: lot.batchId,
                    description: 'Coins expirados',
                    idempotencyKey: `expire:${wallet.id}:${lot.batchId}:${wallet.version}`,
                  }, tx);
                }
              } else {
                const days = Math.ceil((lot.expiresAt.getTime() - now.getTime()) / DAY_MS);
                if (REMINDER_DAYS.has(days)) reminders.push({
                  userId: wallet.membership.userId, walletId: wallet.id, batchId: lot.batchId, days,
                });
              }
            }
          }
          return { expired, walletCount: wallets.length, reminders };
        }, { isolationLevel: apply ? Prisma.TransactionIsolationLevel.Serializable : Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60000 });
        expiredCoins += result.expired;
        walletsChecked += result.walletCount;
        if (apply) {
          for (const reminder of result.reminders) {
            try {
              await this.notifications.send({
                userId: reminder.userId,
                title: `Seus coins vencem em ${reminder.days} dias`,
                body: 'Confira os vencimentos na sua carteira.',
                idempotencyKey: `reminder-${reminder.walletId}-${reminder.batchId}-${reminder.days}`,
              });
            } catch {
              this.logger.warn('Falha ao enfileirar aviso de vencimento');
            }
          }
        }
      } catch (error) {
        issues.push(organization.id);
        this.logger.error(`Falha ao reconciliar expiração da organização ${organization.id}`, error);
      }
    }
    await this.jobRuns.finish(job.id, {
      status: issues.length ? 'FAILED' : 'SUCCESS',
      issuesFound: issues.length,
      details: { apply, expiredCoins, walletsChecked, organizationsWithIssues: issues },
    });
    this.logger.log(`Expiração: modo=${apply ? 'efetivo' : 'projeção'}, carteiras=${walletsChecked}, coins=${expiredCoins}, organizações com divergência=${issues.length}`);
    if (issues.length) throw new Error('Uma ou mais organizações não passaram pela reconciliação de expiração');
  }
}
