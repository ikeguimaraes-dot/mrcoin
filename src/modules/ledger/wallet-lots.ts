import { LedgerEntryType, LedgerReferenceType, Prisma } from '@prisma/client';

export interface LotEntry {
  id: string;
  walletId: string;
  type: LedgerEntryType;
  referenceType: LedgerReferenceType;
  referenceId: string;
  reversalOfId: string | null;
  batchId: string | null;
  amount: number;
  balanceAfter: number;
}

type Allocation = { batchId: string | null; amount: number };
export interface ExpiringLot { batchId: string; amount: number; expiresAt: Date }
type Lots = Map<string | null, number>;

export function replayWalletLots(entries: LotEntry[], batches: Map<string, Date>): Map<string, Lots> {
  const wallets = new Map<string, Lots>();
  const allocations = new Map<string, Allocation[]>();
  const transfers = new Map<string, Allocation[]>();
  const previous = new Map<string, number>();

  function credit(lots: Lots, portions: Allocation[]) {
    for (const portion of portions) {
      lots.set(portion.batchId, (lots.get(portion.batchId) ?? 0) + portion.amount);
    }
  }

  function consume(lots: Lots, amount: number, batchId?: string | null): Allocation[] {
    const portions: Allocation[] = [];
    const ordered = [...lots.keys()].sort((a, b) => {
      if (a === b) return 0;
      if (a === null) return 1;
      if (b === null) return -1;
      const aDate = batches.get(a);
      const bDate = batches.get(b);
      if (!aDate || !bDate) throw new Error('Lote de crédito ausente no histórico');
      return aDate.getTime() - bDate.getTime() || a.localeCompare(b);
    });
    const eligible = batchId === undefined ? ordered : [batchId];
    let remaining = amount;
    for (const id of eligible) {
      const used = Math.min(lots.get(id) ?? 0, remaining);
      if (used > 0) {
        portions.push({ batchId: id, amount: used });
        lots.set(id, (lots.get(id) ?? 0) - used);
        remaining -= used;
      }
      if (remaining === 0) break;
    }
    if (remaining !== 0) throw new Error('Saldo de lotes insuficiente para reconciliar o histórico');
    return portions;
  }

  for (const entry of entries) {
    const lots = wallets.get(entry.walletId) ?? new Map<string | null, number>();
    wallets.set(entry.walletId, lots);
    const delta = entry.balanceAfter - (previous.get(entry.walletId) ?? 0);
    previous.set(entry.walletId, entry.balanceAfter);
    if (Math.abs(delta) !== entry.amount) throw new Error('Delta incompatível com lançamento do histórico');
    let portions: Allocation[];

    if (entry.type === 'REVERSAL') {
      const original = entry.reversalOfId && allocations.get(entry.reversalOfId);
      if (!original) throw new Error('Estorno sem lançamento original no histórico');
      if (delta > 0) {
        portions = original;
        credit(lots, portions);
      } else {
        // Prioriza os lotes do crédito original. Se já foram consumidos,
        // o estorno histórico consumiu o restante do saldo disponível.
        portions = [];
        let remaining = entry.amount;
        for (const part of original) {
          const used = Math.min(part.amount, lots.get(part.batchId) ?? 0, remaining);
          if (used > 0) portions.push(...consume(lots, used, part.batchId));
          remaining -= used;
        }
        if (remaining > 0) portions.push(...consume(lots, remaining));
      }
    } else if (delta > 0) {
      if (entry.referenceType === 'TRANSFER') {
        const transferred = transfers.get(entry.referenceId);
        if (!transferred || transferred.reduce((sum, part) => sum + part.amount, 0) !== entry.amount) {
          throw new Error('Transferência sem débito correspondente no histórico');
        }
        portions = transferred;
        transfers.delete(entry.referenceId);
      } else {
        if (entry.batchId && !batches.has(entry.batchId)) throw new Error('Lote de crédito ausente no histórico');
        portions = [{ batchId: entry.batchId, amount: entry.amount }];
      }
      credit(lots, portions);
    } else {
      portions = consume(lots, entry.amount, entry.batchId ?? undefined);
      if (entry.referenceType === 'TRANSFER') transfers.set(entry.referenceId, portions);
    }

    allocations.set(entry.id, portions);
  }
  if (transfers.size !== 0) throw new Error('Transferência sem crédito correspondente no histórico');
  return wallets;
}

export async function readOrganizationLots(tx: Prisma.TransactionClient, organizationId: string) {
  const [entries, batchRows] = await Promise.all([
    tx.ledgerEntry.findMany({
      where: { wallet: { membership: { organizationId } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true, walletId: true, type: true, amount: true, balanceAfter: true,
        referenceType: true, referenceId: true, batchId: true, reversalOfId: true,
      },
    }),
    tx.coinBatch.findMany({ where: { organizationId }, select: { id: true, expiresAt: true } }),
  ]);
  const batches = new Map(batchRows.map((batch) => [batch.id, batch.expiresAt]));
  return { wallets: replayWalletLots(entries, batches), batches };
}

export function expiringLots(lots: Lots | undefined, batches: Map<string, Date>): ExpiringLot[] {
  const result: ExpiringLot[] = [];
  for (const [batchId, amount] of lots ?? []) {
    if (batchId && amount > 0) {
      const expiresAt = batches.get(batchId);
      if (!expiresAt) throw new Error('Lote de crédito ausente no histórico');
      result.push({ batchId, amount, expiresAt });
    }
  }
  return result.sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());
}
