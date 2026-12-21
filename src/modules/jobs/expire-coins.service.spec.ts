import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { JobRunRecorderService } from './job-run-recorder.service';
import { ExpireCoinsService } from './expire-coins.service';

const prisma = new PrismaService();
const ledger = new LedgerService(prisma);
const organizationIds: string[] = [];
const walletIds: string[] = [];
const userIds: string[] = [];
const jobIds: string[] = [];

const scoped = {
  organization: {
    findMany: () => prisma.organization.findMany({ where: { id: { in: organizationIds } } }),
  },
  $transaction: prisma.$transaction.bind(prisma),
} as unknown as PrismaService;
const recorder = new JobRunRecorderService(prisma);
const notifications = { send: jest.fn().mockResolvedValue(undefined) };
const service = new ExpireCoinsService(scoped, ledger, recorder, notifications);

async function wallet(organizationId: string) {
  const id = randomUUID();
  const user = await prisma.user.create({
    data: { cpfEncrypted: id, cpfHash: id, name: 'Expiry test' },
  });
  userIds.push(user.id);
  const member = await prisma.membership.create({ data: { userId: user.id, organizationId, type: 'CUSTOMER' } });
  const result = await prisma.wallet.create({ data: { membershipId: member.id } });
  walletIds.push(result.id);
  return result;
}

async function run(now: Date, apply: boolean) {
  await service.run(now, apply);
  const run = await prisma.jobRun.findFirstOrThrow({ where: { jobName: 'EXPIRE_COINS' }, orderBy: { startedAt: 'desc' } });
  jobIds.push(run.id);
  return run;
}

afterAll(async () => {
  await prisma.jobRun.deleteMany({ where: { id: { in: jobIds } } });
  await prisma.ledgerEntry.deleteMany({ where: { walletId: { in: walletIds } } });
  await prisma.wallet.deleteMany({ where: { id: { in: walletIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.coinBatch.deleteMany({ where: { organizationId: { in: organizationIds } } });
  await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } });
  await prisma.$disconnect();
});

it('projeta, expira saldo FIFO transferido e não debita novamente no retry', async () => {
  const id = randomUUID();
  const organization = await prisma.organization.create({ data: { name: 'Expiry test', cnpj: id.replace(/-/g, '').slice(0, 14) } });
  organizationIds.push(organization.id);
  const from = await wallet(organization.id);
  const to = await wallet(organization.id);
  const now = new Date('2026-12-21T12:00:00Z');
  const old = await prisma.coinBatch.create({
    data: { organizationId: organization.id, totalCoins: 100, remainingCoins: 0, priceInCents: 100,
      expiresAt: new Date('2026-12-20T12:00:00Z') },
  });
  const fresh = await prisma.coinBatch.create({
    data: { organizationId: organization.id, totalCoins: 80, remainingCoins: 0, priceInCents: 80,
      expiresAt: new Date('2027-01-05T12:00:00Z') },
  });
  for (const [batch, amount] of [[old, 100], [fresh, 80]] as const) {
    await ledger.post({ walletId: from.id, amount, type: 'CREDIT', referenceType: 'DISTRIBUTION',
      referenceId: randomUUID(), idempotencyKey: randomUUID(), description: 'Credit test', batchId: batch.id });
  }
  const transferId = randomUUID();
  await ledger.transferBetweenWallets({
    fromWalletId: from.id, toWalletId: to.id, amount: 120, referenceId: transferId,
    debitDescription: 'Transfer', creditDescription: 'Transfer',
    debitIdempotencyKey: randomUUID(), creditIdempotencyKey: randomUUID(),
  });
  await ledger.post({ walletId: to.id, type: 'DEBIT', amount: 40, referenceType: 'REDEMPTION',
    referenceId: randomUUID(), idempotencyKey: randomUUID(), description: 'Redemption' });

  const dry = await run(now, false);
  expect(dry.details).toMatchObject({ apply: false, expiredCoins: 60 });
  expect((await ledger.getBalance(to.id)).cachedBalance).toBe(80);
  expect(notifications.send).not.toHaveBeenCalled();

  const real = await run(now, true);
  expect(real.status).toBe('SUCCESS');
  expect((await ledger.getBalance(from.id)).cachedBalance).toBe(60);
  expect((await ledger.getBalance(to.id)).cachedBalance).toBe(20);
  expect(await prisma.ledgerEntry.count({ where: { walletId: to.id, type: 'EXPIRE', batchId: old.id } })).toBe(1);
  await run(now, true);
  expect((await ledger.getBalance(to.id)).cachedBalance).toBe(20);
  expect(await prisma.ledgerEntry.count({ where: { walletId: to.id, type: 'EXPIRE' } })).toBe(1);
});
