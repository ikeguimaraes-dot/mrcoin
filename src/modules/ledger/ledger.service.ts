import { Injectable } from '@nestjs/common';
import { LedgerEntry, LedgerEntryType, LedgerReferenceType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PostLedgerEntryInput, postLedgerEntrySchema } from './dto/post-ledger-entry.schema';
import {
  ReverseLedgerEntryInput,
  reverseLedgerEntrySchema,
} from './dto/reverse-ledger-entry.schema';
import { IdempotencyConflictException } from './exceptions/idempotency-conflict.exception';
import { InsufficientBalanceException } from './exceptions/insufficient-balance.exception';
import { InvalidReversalException } from './exceptions/invalid-reversal.exception';
import { LedgerConcurrencyException } from './exceptions/ledger-concurrency.exception';
import { computeEntryHash, GENESIS_HASH } from './hash.util';
import { SAFE_LEDGER_ENTRY_SELECT, SafeLedgerEntry } from './safe-ledger-entry.util';

type TransactionClient = Prisma.TransactionClient;

const MAX_RETRIES = 3;
const PRISMA_UNIQUE_CONSTRAINT_ERROR_CODE = 'P2002';

interface EntryCoreInput {
  walletId: string;
  type: LedgerEntryType;
  delta: number;
  amount: number;
  referenceType: LedgerReferenceType;
  referenceId: string;
  description: string;
  batchId: string | null;
  distributionItemId: string | null;
  idempotencyKey: string;
  reversalOfId: string | null;
}

export interface TransferBetweenWalletsInput {
  fromWalletId: string;
  toWalletId: string;
  amount: number;
  referenceId: string;
  debitDescription: string;
  creditDescription: string;
  debitIdempotencyKey: string;
  creditIdempotencyKey: string;
}

/** Sinaliza conflito de optimistic lock para o loop de retry. Nunca escapa do service. */
class LedgerVersionConflictError extends Error {
  constructor() {
    super('Conflito de optimistic lock na wallet');
  }
}

@Injectable()
export class LedgerService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Único ponto autorizado a mover coins (regra 1 do CLAUDE.md). `type` não inclui
   * REVERSAL de propósito — reversões só se criam via `reverse()`, que sabe calcular
   * a direção correta a partir do entry original.
   */
  async post(rawInput: PostLedgerEntryInput, tx?: TransactionClient, validate?: (tx: TransactionClient) => Promise<void>): Promise<LedgerEntry> {
    const input = postLedgerEntrySchema.parse(rawInput);
    const delta = input.type === 'CREDIT' ? input.amount : -input.amount;

    return this.execute(
      {
        walletId: input.walletId,
        type: input.type,
        delta,
        amount: input.amount,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        description: input.description,
        batchId: input.batchId ?? null,
        distributionItemId: input.distributionItemId ?? null,
        idempotencyKey: input.idempotencyKey,
        reversalOfId: null,
      },
      tx,
      validate,
    );
  }

  /** Cria um entry REVERSAL. Nunca edita o entry original (regra 5 do CLAUDE.md). */
  async reverse(rawInput: ReverseLedgerEntryInput, tx?: TransactionClient): Promise<LedgerEntry> {
    const input = reverseLedgerEntrySchema.parse(rawInput);
    const client = tx ?? this.prisma;
    const original = await client.ledgerEntry.findUniqueOrThrow({
      where: { id: input.entryId },
    });

    if (original.type === 'REVERSAL') {
      throw new InvalidReversalException(original.id);
    }

    const delta = original.type === 'CREDIT' ? -original.amount : original.amount;

    return this.execute(
      {
        walletId: original.walletId,
        type: 'REVERSAL',
        delta,
        amount: original.amount,
        referenceType: 'REVERSAL',
        referenceId: original.id,
        description: input.reason,
        batchId: original.batchId,
        distributionItemId: original.distributionItemId,
        idempotencyKey: input.idempotencyKey,
        reversalOfId: original.id,
      },
      tx,
    );
  }

  /**
   * Move coins entre duas wallets atomicamente — DEBIT numa, CREDIT na outra, na MESMA
   * `$transaction`, com o próprio retry-on-conflito-de-versão (mesmo espírito de
   * `executeWithRetry`, adaptado pra duas wallets). `post()` sozinho não serve aqui: quando
   * chamado com `tx` externo ele pula o retry (fica a cargo de quem compôs a transação), e
   * não dá pra reaproveitar `executeWithRetry` porque ele assume uma wallet só. Único
   * chamador esperado: TransferService — por isso não faz a checagem de replay-mismatch
   * mais rígida que `post()` faz pra chamadores arbitrários (`assertIdempotentReplayMatches`).
   */
  async transferBetweenWallets(
    input: TransferBetweenWalletsInput,
    attempt = 1,
    validateRecipient?: (tx: TransactionClient) => Promise<void>,
  ): Promise<{ debitEntry: LedgerEntry; creditEntry: LedgerEntry }> {
    const [existingDebit, existingCredit] = await Promise.all([
      this.prisma.ledgerEntry.findUnique({ where: { idempotencyKey: input.debitIdempotencyKey } }),
      this.prisma.ledgerEntry.findUnique({ where: { idempotencyKey: input.creditIdempotencyKey } }),
    ]);
    if (existingDebit && existingCredit) {
      if (existingDebit.walletId !== input.fromWalletId || existingCredit.walletId !== input.toWalletId ||
          existingDebit.amount !== input.amount || existingCredit.amount !== input.amount ||
          existingDebit.referenceId !== input.referenceId || existingCredit.referenceId !== input.referenceId) {
        throw new IdempotencyConflictException(input.debitIdempotencyKey, {});
      }
      return { debitEntry: existingDebit, creditEntry: existingCredit };
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        if (validateRecipient) await validateRecipient(tx);
        // Ordenação fixa evita deadlocks entre transferências em sentidos opostos.
        await tx.$queryRaw`SELECT id FROM "Wallet" WHERE id IN (${input.fromWalletId}, ${input.toWalletId}) ORDER BY id FOR UPDATE`;
        return this.executeTransferEntries(tx, input);
      });
    } catch (error) {
      if (error instanceof LedgerVersionConflictError) {
        if (attempt >= MAX_RETRIES) {
          throw new LedgerConcurrencyException(input.fromWalletId, attempt);
        }
        return this.transferBetweenWallets(input, attempt + 1, validateRecipient);
      }

      if (this.isIdempotencyKeyUniqueViolation(error)) {
        const [debitEntry, creditEntry] = await Promise.all([
          this.prisma.ledgerEntry.findUniqueOrThrow({
            where: { idempotencyKey: input.debitIdempotencyKey },
          }),
          this.prisma.ledgerEntry.findUniqueOrThrow({
            where: { idempotencyKey: input.creditIdempotencyKey },
          }),
        ]);
        if (debitEntry.walletId !== input.fromWalletId || creditEntry.walletId !== input.toWalletId ||
            debitEntry.amount !== input.amount || creditEntry.amount !== input.amount ||
            debitEntry.referenceId !== input.referenceId || creditEntry.referenceId !== input.referenceId) {
          throw new IdempotencyConflictException(input.debitIdempotencyKey, {});
        }
        return { debitEntry, creditEntry };
      }

      throw error;
    }
  }

  private async executeTransferEntries(
    tx: TransactionClient,
    input: TransferBetweenWalletsInput,
  ): Promise<{ debitEntry: LedgerEntry; creditEntry: LedgerEntry }> {
    const debitEntry = await this.executeEntry(tx, {
      walletId: input.fromWalletId,
      type: 'DEBIT',
      delta: -input.amount,
      amount: input.amount,
      referenceType: 'TRANSFER',
      referenceId: input.referenceId,
      description: input.debitDescription,
      batchId: null,
      distributionItemId: null,
      idempotencyKey: input.debitIdempotencyKey,
      reversalOfId: null,
    });
    const creditEntry = await this.executeEntry(tx, {
      walletId: input.toWalletId,
      type: 'CREDIT',
      delta: input.amount,
      amount: input.amount,
      referenceType: 'TRANSFER',
      referenceId: input.referenceId,
      description: input.creditDescription,
      batchId: null,
      distributionItemId: null,
      idempotencyKey: input.creditIdempotencyKey,
      reversalOfId: null,
    });
    return { debitEntry, creditEntry };
  }

  async getBalance(
    walletId: string,
  ): Promise<{ walletId: string; cachedBalance: number; version: number }> {
    const wallet = await this.prisma.wallet.findUniqueOrThrow({ where: { id: walletId } });
    return { walletId: wallet.id, cachedBalance: wallet.cachedBalance, version: wallet.version };
  }

  async getEntries(
    walletId: string,
    options?: { cursor?: string; limit?: number },
  ): Promise<{ items: SafeLedgerEntry[]; nextCursor: string | null }> {
    const limit = options?.limit ?? 20;
    const items = await this.prisma.ledgerEntry.findMany({
      where: { walletId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: SAFE_LEDGER_ENTRY_SELECT,
      ...(options?.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
    });

    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    const last = page[page.length - 1];

    return { items: page, nextCursor: hasMore && last ? last.id : null };
  }

  private async execute(input: EntryCoreInput, tx?: TransactionClient, validate?: (tx: TransactionClient) => Promise<void>): Promise<LedgerEntry> {
    const existing = await (tx ?? this.prisma).ledgerEntry.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });

    if (existing) {
      this.assertIdempotentReplayMatches(existing, input);
      return existing;
    }

    if (tx) {
      if (validate) await validate(tx);
      return this.executeEntry(tx, input);
    }

    return this.executeWithRetry(input, 1, validate);
  }

  private async executeWithRetry(input: EntryCoreInput, attempt: number, validate?: (tx: TransactionClient) => Promise<void>): Promise<LedgerEntry> {
    try {
      return await this.prisma.$transaction(async (txClient) => {
        if (validate) {
          await txClient.$queryRaw`SELECT id FROM "Wallet" WHERE id = ${input.walletId} FOR UPDATE`;
          const existing = await txClient.ledgerEntry.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
          if (existing) {
            this.assertIdempotentReplayMatches(existing, input);
            return existing;
          }
          await validate(txClient);
        }
        return this.executeEntry(txClient, input);
      });
    } catch (error) {
      if (error instanceof LedgerVersionConflictError) {
        if (attempt >= MAX_RETRIES) {
          throw new LedgerConcurrencyException(input.walletId, attempt);
        }
        return this.executeWithRetry(input, attempt + 1, validate);
      }

      if (this.isIdempotencyKeyUniqueViolation(error)) {
        const existing = await this.prisma.ledgerEntry.findUniqueOrThrow({
          where: { idempotencyKey: input.idempotencyKey },
        });
        this.assertIdempotentReplayMatches(existing, input);
        return existing;
      }

      throw error;
    }
  }

  private async executeEntry(tx: TransactionClient, input: EntryCoreInput): Promise<LedgerEntry> {
    const wallet = await tx.wallet.findUniqueOrThrow({ where: { id: input.walletId } });
    const balanceAfter = wallet.cachedBalance + input.delta;

    if (balanceAfter < 0) {
      throw new InsufficientBalanceException(input.walletId, -input.delta, wallet.cachedBalance);
    }

    const updateResult = await tx.wallet.updateMany({
      where: { id: wallet.id, version: wallet.version },
      data: { cachedBalance: balanceAfter, version: { increment: 1 } },
    });

    if (updateResult.count === 0) {
      throw new LedgerVersionConflictError();
    }

    const previousEntry = await tx.ledgerEntry.findFirst({
      where: { walletId: input.walletId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const prevHash = previousEntry?.hash ?? GENESIS_HASH;
    const createdAt = new Date();

    const hash = computeEntryHash(prevHash, {
      walletId: input.walletId,
      type: input.type,
      amount: input.amount,
      balanceAfter,
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      idempotencyKey: input.idempotencyKey,
      batchId: input.batchId,
      createdAt,
    });

    return tx.ledgerEntry.create({
      data: {
        walletId: input.walletId,
        type: input.type,
        amount: input.amount,
        balanceAfter,
        idempotencyKey: input.idempotencyKey,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        batchId: input.batchId ?? undefined,
        distributionItemId: input.distributionItemId ?? undefined,
        description: input.description,
        prevHash,
        hash,
        reversalOfId: input.reversalOfId ?? undefined,
        createdAt,
      },
    });
  }

  private assertIdempotentReplayMatches(existing: LedgerEntry, input: EntryCoreInput): void {
    const matches =
      existing.walletId === input.walletId &&
      existing.type === input.type &&
      existing.amount === input.amount &&
      existing.referenceType === input.referenceType &&
      existing.referenceId === input.referenceId;

    if (!matches) {
      throw new IdempotencyConflictException(input.idempotencyKey, {
        existingEntryId: existing.id,
      });
    }
  }

  private isIdempotencyKeyUniqueViolation(error: unknown): boolean {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
      return false;
    }

    const target = error.meta?.target;
    return error.code === PRISMA_UNIQUE_CONSTRAINT_ERROR_CODE && Array.isArray(target)
      ? target.includes('idempotencyKey')
      : false;
  }
}
