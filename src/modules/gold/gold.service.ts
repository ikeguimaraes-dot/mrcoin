import {
  Injectable,
  ForbiddenException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { databaseTable } from '../../common/database/table-reference.util';
import { decryptCpf, encryptCpf, maskCpf } from '../../common/crypto/cpf-crypto.util';
import { TransactionPinService } from '../users/transaction-pin.service';
import { requireIdempotencyKey } from '../../common/http/require-idempotency-key.util';

type Tx = Prisma.TransactionClient;
const id = z.string().min(1).max(64);
const quantity = z.number().int().min(1).max(10000000);
export const companyInput = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('CONVERT'),
      quantity,
      coinsPerGold: quantity,
      centsPerGold: quantity,
    })
    .strict(),
  z
    .object({
      kind: z.literal('DISTRIBUTE'),
      quantity,
      members: z.array(id).min(1).max(100),
      centsPerGold: quantity,
    })
    .strict(),
]);
const personal = z.object({ organizationId: id, transactionPin: z.string().regex(/^\d{4,6}$/) });
export const profileInput = personal
  .extend({
    name: z
      .string()
      .trim()
      .min(5)
      .max(160)
      .regex(/^[\p{L}\p{M}'’-]+(?: [\p{L}\p{M}'’-]+)+$/u),
    phone: z.string().regex(/^[1-9]\d9\d{8}$/),
    pix: z.discriminatedUnion('type', [
      z.object({ type: z.literal('CPF') }).strict(),
      z.object({ type: z.literal('PHONE') }).strict(),
      z.object({ type: z.literal('EMAIL'), value: z.string().trim().max(254).email() }),
      z.object({ type: z.literal('RANDOM'), value: z.string().uuid() }),
    ]),
  })
  .strict();
export const withdrawInput = personal
  .extend({ quantity, version: id, centsPerGold: quantity })
  .strict();
export const decisionInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('REVIEW') }).strict(),
  z
    .object({
      action: z.literal('REJECTED'),
      reason: z.string().trim().min(5).max(200),
      unpaid: z.literal(true),
    })
    .strict(),
  z
    .object({
      action: z.literal('PAID'),
      receipt: z
        .string()
        .trim()
        .regex(/^E\d{8}\d{12}[a-zA-Z0-9]{11}$/),
      verified: z.literal(true),
    })
    .strict(),
]);
function rules() {
  return { coinsPerGold: 1, centsPerGold: 100, minimum: 1 };
}
function fail(message: string): never {
  throw new ConflictException(message);
}
function key(value: string | undefined) {
  const k = requireIdempotencyKey(value);
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(k)) throw new BadRequestException('Identificador inválido.');
  return k;
}
function decode(s: string) {
  return JSON.parse(decryptCpf(s)) as {
    name: string;
    phone: string;
    type: string;
    value: string;
    cpf: string;
  };
}
const active = {
  type: 'EMPLOYEE',
  status: 'ACTIVE',
  user: { status: 'ACTIVE' },
  organization: { status: 'ACTIVE' },
} as const;
const open = ['PENDING', 'REVIEW'] as const;
async function lock(tx: Tx, org: string) {
  await tx.$queryRaw`SELECT "id" FROM ${databaseTable('Organization')} WHERE "id" = ${org} FOR UPDATE`;
  if (!(await tx.organization.count({ where: { id: org, status: 'ACTIVE' } })))
    throw new ForbiddenException();
}
async function authorizeCompany(tx: Tx, organizationId: string, actorId: string) {
  const admin = await tx.adminUser.findFirst({
    where: {
      id: actorId,
      organizationId,
      status: 'ACTIVE',
      organization: { status: 'ACTIVE' },
      role: { in: ['OWNER', 'MANAGER'] },
      mustChangePassword: false,
    },
    select: { id: true },
  });
  if (!admin) throw new ForbiddenException('Acesso restrito aos gestores ativos da empresa.');
}
// Compare integer cents against the original quantity, never the remaining stock.
function convertible(batch: { totalCoins: number; priceInCents: number }) {
  return batch.totalCoins > 0 && batch.priceInCents >= batch.totalCoins * 100;
}
async function stock(tx: Tx, organizationId: string) {
  const groups = await tx.goldOperation.groupBy({
    by: ['kind'],
    where: { organizationId, kind: { in: ['CONVERT', 'DISTRIBUTE'] } },
    _sum: { quantity: true },
  });
  return groups.reduce((a, g) => a + (g.kind === 'CONVERT' ? 1 : -1) * (g._sum.quantity ?? 0), 0);
}
async function balance(tx: Tx, membershipId: string) {
  const credits = await tx.goldCredit.aggregate({
    where: { membershipId },
    _sum: { quantity: true },
  });
  const used = await tx.goldWithdrawal.aggregate({
    where: { membershipId, status: { not: 'REJECTED' } },
    _sum: { quantity: true },
  });
  return (credits._sum.quantity ?? 0) - (used._sum.quantity ?? 0);
}
async function member(tx: Tx, userId: string, organizationId: string) {
  const m = await tx.membership.findFirst({
    where: { ...active, userId, organizationId },
    select: { id: true, user: { select: { cpfEncrypted: true, goldProfile: true } } },
  });
  if (!m) throw new ForbiddenException('Carteira de funcionário indisponível.');
  return m;
}
@Injectable()
export class GoldService {
  constructor(
    private db: PrismaService,
    private pins: TransactionPinService,
  ) {}
  async company(organizationId: string, actorId: string) {
    const config = rules();
    return this.db.$transaction(
      async (tx) => {
        await authorizeCompany(tx, organizationId, actorId);
        const batches = await tx.coinBatch.findMany({
          where: {
            organizationId,
            status: 'PAID',
            expiresAt: { gt: new Date() },
            remainingCoins: { gt: 0 },
          },
          select: { totalCoins: true, remainingCoins: true, priceInCents: true },
        });
        const members = await tx.membership.findMany({
          where: { ...active, organizationId, departedAt: null },
          select: { id: true, user: { select: { name: true, cpfEncrypted: true } } },
          orderBy: { user: { name: 'asc' } },
        });
        const history = await tx.goldOperation.findMany({
          where: { organizationId, kind: { not: 'WITHDRAW' } },
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: {
            id: true,
            kind: true,
            quantity: true,
            createdAt: true,
            credits: {
              select: {
                quantity: true,
                membership: { select: { user: { select: { name: true } } } },
              },
            },
          },
        });
        return {
          ...config,
          coins: batches.filter(convertible).reduce((sum, b) => sum + b.remainingCoins, 0),
          excluded: batches
            .filter((b) => !convertible(b))
            .reduce((sum, b) => sum + b.remainingCoins, 0),
          gold: await stock(tx, organizationId),
          members: members.map((m) => ({
            id: m.id,
            name: m.user.name,
            cpf: maskCpf(decryptCpf(m.user.cpfEncrypted)),
          })),
          history,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
  async move(
    organizationId: string,
    actorId: string,
    k: string | undefined,
    input: z.infer<typeof companyInput>,
  ) {
    const config = rules(),
      requestKey = key(k),
      intent = JSON.stringify(input);
    const ids = input.kind === 'DISTRIBUTE' ? input.members : [];
    const total = input.quantity * (ids.length || 1);
    if (
      new Set(ids).size !== ids.length ||
      total > 10000000 ||
      total * config.centsPerGold > 2147483647
    )
      throw new BadRequestException('Confira o valor e os destinatários.');
    return this.db.$transaction(async (tx) => {
      await lock(tx, organizationId);
      await authorizeCompany(tx, organizationId, actorId);
      const old = await tx.goldOperation.findFirst({
        where: { organizationId, actorId, requestKey },
      });
      if (old) {
        if (old.intent !== intent) fail('Pedido diferente com a mesma chave.');
        return { id: old.id };
      }
      if (config.centsPerGold !== input.centsPerGold) fail('Atualize a cotação.');
      const data = {
        organizationId,
        actorId,
        requestKey,
        intent,
        kind: input.kind,
        quantity: total,
        centsPerGold: config.centsPerGold,
        coinsPerGold: config.coinsPerGold,
      };
      if (input.kind === 'CONVERT') {
        if (input.coinsPerGold !== config.coinsPerGold) fail('Atualize a cotação.');
        let left = total * config.coinsPerGold;
        const sources: { batchId: string; coins: number }[] = [];
        const batches = await tx.coinBatch.findMany({
          where: {
            organizationId,
            status: 'PAID',
            expiresAt: { gt: new Date() },
            remainingCoins: { gt: 0 },
          },
          orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
        });
        for (const b of batches) {
          if (!convertible(b)) continue;
          const coins = Math.min(left, b.remainingCoins);
          const result = await tx.coinBatch.updateMany({
            where: {
              id: b.id,
              organizationId,
              totalCoins: b.totalCoins,
              priceInCents: b.priceInCents,
              status: 'PAID',
              remainingCoins: { gte: coins },
              expiresAt: { gt: new Date() },
            },
            data: { remainingCoins: { decrement: coins } },
          });
          if (!result.count) fail('O estoque mudou. Atualize os valores.');
          sources.push({ batchId: b.id, coins });
          left -= coins;
          if (!left) break;
        }
        if (left) fail('Saldo insuficiente nos lotes pagos a pelo menos R$ 1,00 por Coin.');
        return tx.goldOperation.create({
          data: { ...data, sources: { create: sources } },
          select: { id: true },
        });
      }
      if ((await stock(tx, organizationId)) < total) fail('Saldo de Gold Coins insuficiente.');
      await tx.$queryRaw`SELECT "id" FROM ${databaseTable('Membership')} WHERE "organizationId"=${organizationId} AND "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
      if (
        (await tx.membership.count({
          where: { ...active, organizationId, departedAt: null, id: { in: ids } },
        })) !== ids.length
      )
        fail('Confira os funcionários selecionados.');
      return tx.goldOperation.create({
        data: {
          ...data,
          credits: {
            create: ids.map((membershipId) => ({ membershipId, quantity: input.quantity })),
          },
        },
        select: { id: true },
      });
    });
  }
  async wallet(userId: string, organizationId: string) {
    const config = rules();
    return this.db.$transaction(
      async (tx) => {
        const m = await member(tx, userId, organizationId);
        const p = m.user.goldProfile,
          info = p ? decode(p.encrypted) : null;
        const history = await tx.goldWithdrawal.findMany({
          where: { membershipId: m.id },
          orderBy: { createdAt: 'desc' },
          select: {
            operationId: true,
            quantity: true,
            cents: true,
            status: true,
            createdAt: true,
            reason: true,
            receipt: true,
          },
        });
        return {
          ...config,
          gold: await balance(tx, m.id),
          cpf: maskCpf(decryptCpf(m.user.cpfEncrypted)),
          profile:
            p && info
              ? {
                  version: p.version,
                  type: info.type,
                  ending: info.value.slice(-4),
                  phone: info.phone.slice(-4),
                  name: info.name,
                }
              : null,
          history,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
  async save(userId: string, input: z.infer<typeof profileInput>) {
    rules();
    await this.pins.verifyPin(userId, input.transactionPin);
    return this.db.$transaction(async (tx) => {
      await lock(tx, input.organizationId);
      const m = await member(tx, userId, input.organizationId);
      const cpf = decryptCpf(m.user.cpfEncrypted),
        { name, phone, pix } = input;
      const value = pix.type === 'CPF' ? cpf : pix.type === 'PHONE' ? '+55' + phone : pix.value;
      const data = {
        encrypted: encryptCpf(JSON.stringify({ name, phone, cpf, type: pix.type, value })),
        version: randomUUID(),
      };
      return tx.goldProfile.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
        select: { version: true },
      });
    });
  }
  async request(userId: string, k: string | undefined, input: z.infer<typeof withdrawInput>) {
    const config = rules(),
      { organizationId, quantity, version, centsPerGold } = input,
      requestKey = key(k);
    const intent = JSON.stringify({ quantity, version, centsPerGold });
    await this.pins.verifyPin(userId, input.transactionPin);
    return this.db.$transaction(async (tx) => {
      await lock(tx, organizationId);
      const m = await member(tx, userId, organizationId);
      const old = await tx.goldOperation.findFirst({
        where: { organizationId, actorId: userId, requestKey },
      });
      if (old) {
        if (old.intent !== intent) fail('Solicitação diferente com a mesma chave.');
        return { id: old.id };
      }
      const p = m.user.goldProfile;
      if (
        !p ||
        p.version !== version ||
        decode(p.encrypted).cpf !== decryptCpf(m.user.cpfEncrypted)
      )
        fail('Confira o cadastro Pix.');
      if (
        centsPerGold !== config.centsPerGold ||
        quantity < config.minimum ||
        quantity * centsPerGold > 2147483647
      )
        fail('Confira a cotação e o valor mínimo.');
      if (
        await tx.goldWithdrawal.count({ where: { membershipId: m.id, status: { in: [...open] } } })
      )
        fail('Já há um saque em andamento.');
      if ((await balance(tx, m.id)) < quantity) fail('Gold Coins insuficientes.');
      return tx.goldOperation.create({
        data: {
          organizationId,
          actorId: userId,
          requestKey,
          intent,
          kind: 'WITHDRAW',
          quantity,
          centsPerGold,
          coinsPerGold: config.coinsPerGold,
          withdrawal: {
            create: {
              membershipId: m.id,
              quantity,
              cents: quantity * centsPerGold,
              encrypted: p.encrypted,
            },
          },
        },
        select: { id: true },
      });
    });
  }
  async operator(id: string) {
    if (!(await this.db.platformAdmin.count({ where: { id, status: 'ACTIVE', mfaEnabled: true } })))
      throw new ForbiddenException();
  }
  async queue(actor: string) {
    await this.operator(actor);
    const rows = await this.db.goldWithdrawal.findMany({
      orderBy: [{ status: 'asc' }, { createdAt: 'asc' }],
      select: {
        operationId: true,
        cents: true,
        quantity: true,
        status: true,
        createdAt: true,
        reviewerId: true,
        receipt: true,
        operation: { select: { organization: { select: { name: true } } } },
      },
    });
    return rows.map(({ reviewerId, operation, ...r }) => ({
      ...r,
      company: operation.organization.name,
      mine: actor === reviewerId,
    }));
  }
  async decide(actor: string, operationId: string, d: z.infer<typeof decisionInput>) {
    await this.operator(actor);
    return this.db
      .$transaction(async (tx) => {
        const row = await tx.goldWithdrawal.findUnique({ where: { operationId } });
        if (!row) throw new ForbiddenException();
        if (
          d.action === row.status &&
          row.reviewerId === actor &&
          d.action !== 'REVIEW' &&
          (d.action === 'PAID' ? d.receipt === row.receipt : d.reason === row.reason)
        )
          return { status: row.status };
        if (!row.encrypted) fail('Saque já concluído.');
        const review = d.action === 'REVIEW';
        if (review && row.status === 'REVIEW' && row.reviewerId === actor) {
          await tx.platformAdminAuditLog.create({
            data: {
              platformAdminId: actor,
              action: 'GOLD_VIEW',
              payload: { operationId },
              ip: 'unknown',
            },
          });
          return { status: row.status, details: decode(row.encrypted) };
        }
        const result = await tx.goldWithdrawal.updateMany({
          where: {
            operationId,
            status: review ? 'PENDING' : 'REVIEW',
            reviewerId: review ? null : actor,
          },
          data: {
            status: d.action,
            reviewerId: actor,
            encrypted: review ? undefined : null,
            receipt: d.action === 'PAID' ? d.receipt : undefined,
            reason: d.action === 'REJECTED' ? d.reason : undefined,
          },
        });
        if (!result.count) fail('Outro operador já assumiu ou concluiu este saque.');
        await tx.platformAdminAuditLog.create({
          data: {
            platformAdminId: actor,
            action: 'GOLD_' + d.action,
            payload: { operationId },
            ip: 'unknown',
          },
        });
        return { status: d.action, details: review ? decode(row.encrypted) : undefined };
      })
      .catch((e: unknown) => {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
          fail('Identificador Pix já registrado.');
        throw e;
      });
  }
}
