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
    shareWithEmployer: z.literal(true),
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
export const removeInput = personal.strict();
export const awardInput = z.object({ operationId: id, membershipId: id }).strict();
export const paidInput = awardInput.extend({ version: id, confirmed: z.literal(true) });
function rules() {
  return { coinsPerGold: 1, centsPerGold: 100 };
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
  };
}
const active = {
  type: 'EMPLOYEE',
  status: 'ACTIVE',
  user: { status: 'ACTIVE' },
  organization: { status: 'ACTIVE' },
} as const;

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
async function member(tx: Tx, userId: string, organizationId: string) {
  const m = await tx.membership.findFirst({
    where: { ...active, userId, organizationId },
    select: { id: true, awardContact: true, user: { select: { cpfEncrypted: true } } },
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

          select: {
            id: true,
            kind: true,
            quantity: true,
            createdAt: true,
            credits: {
              select: {
                quantity: true,
                membershipId: true,
                paidAt: true,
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
    return this.db.$transaction(async (tx) => {
      const m = await member(tx, userId, organizationId);
      const p = m.awardContact;
      const info = p ? decode(p.encrypted) : null;
      const credits = await tx.goldCredit.findMany({
        where: { membershipId: m.id, operation: { organizationId, kind: 'DISTRIBUTE' } },
        select: {
          operationId: true,
          quantity: true,
          paidAt: true,
          operation: { select: { createdAt: true, centsPerGold: true } },
        },
        orderBy: { operation: { createdAt: 'desc' } },
      });
      return {
        cpf: maskCpf(decryptCpf(m.user.cpfEncrypted)),
        profile: info
          ? {
              type: info.type,
              ending: info.value.slice(-4),
              phone: info.phone.slice(-4),
              name: info.name,
            }
          : null,
        history: credits.map(({ operation, ...r }) => ({
          ...r,
          createdAt: operation.createdAt,
          cents: r.quantity * operation.centsPerGold,
        })),
      };
    });
  }
  async save(userId: string, input: z.infer<typeof profileInput>) {
    await this.pins.verifyPin(userId, input.transactionPin);
    return this.db.$transaction(async (tx) => {
      await lock(tx, input.organizationId);
      const m = await member(tx, userId, input.organizationId);
      const cpf = decryptCpf(m.user.cpfEncrypted),
        { name, phone, pix } = input;
      const value = pix.type === 'CPF' ? cpf : pix.type === 'PHONE' ? '+55' + phone : pix.value;
      const data = {
        encrypted: encryptCpf(JSON.stringify({ name, phone, type: pix.type, value })),
        version: randomUUID(),
        authorizedAt: new Date(),
      };
      return tx.awardContact.upsert({
        where: { membershipId: m.id },
        create: { membershipId: m.id, ...data },
        update: data,
        select: { version: true },
      });
    });
  }

  async remove(userId: string, input: z.infer<typeof removeInput>) {
    await this.pins.verifyPin(userId, input.transactionPin);
    return this.db.$transaction(async (tx) => {
      await lock(tx, input.organizationId);
      const m = await member(tx, userId, input.organizationId);
      await tx.awardContact.deleteMany({ where: { membershipId: m.id } });
      return { removed: true };
    });
  }
  private async recipient(
    tx: Tx,
    organizationId: string,
    actor: string,
    ref: z.infer<typeof awardInput>,
  ) {
    await lock(tx, organizationId);
    await authorizeCompany(tx, organizationId, actor);
    const credit = await tx.goldCredit.findFirst({
      where: {
        operationId: ref.operationId,
        membershipId: ref.membershipId,
        operation: { organizationId, kind: 'DISTRIBUTE' },
        membership: { ...active, organizationId },
        paidAt: null,
      },
      select: { membership: { select: { awardContact: true } } },
    });
    if (!credit) throw new ForbiddenException('Premiação indisponível para consulta.');
    const contact = credit.membership.awardContact;
    if (!contact)
      fail('O funcionário ainda não autorizou o envio dos dados Pix para esta empresa.');
    return contact;
  }
  async details(organizationId: string, actor: string, ref: z.infer<typeof awardInput>) {
    return this.db.$transaction(async (tx) => {
      const contact = await this.recipient(tx, organizationId, actor, ref);
      return { ...decode(contact.encrypted), version: contact.version };
    });
  }
  async paid(organizationId: string, actor: string, ref: z.infer<typeof paidInput>) {
    return this.db.$transaction(async (tx) => {
      const contact = await this.recipient(tx, organizationId, actor, ref);
      if (ref.version !== contact.version)
        fail('O cadastro mudou. Confira os dados atuais antes de registrar o pagamento.');
      const r = await tx.goldCredit.updateMany({
        where: { operationId: ref.operationId, membershipId: ref.membershipId, paidAt: null },
        data: { paidAt: new Date(), paidBy: actor },
      });
      if (!r.count) fail('Pagamento já informado.');
      return { recorded: true };
    });
  }
}
