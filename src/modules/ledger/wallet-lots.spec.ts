import { expiringLots, LotEntry, replayWalletLots } from './wallet-lots';

function entry(id: string, walletId: string, type: LotEntry['type'], amount: number, balanceAfter: number,
  referenceType: LotEntry['referenceType'], batchId: string | null = null, referenceId = id,
  reversalOfId: string | null = null): LotEntry {
  return { id, walletId, type, amount, balanceAfter, referenceType, batchId, referenceId, reversalOfId };
}

const batches = new Map([
  ['old', new Date('2026-10-01')],
  ['new', new Date('2027-01-01')],
]);

describe('Reconciliação FIFO dos lotes', () => {
  it('consome o lote mais próximo do vencimento mesmo se o débito antigo não tem batchId', () => {
    const state = replayWalletLots([
      entry('1', 'a', 'CREDIT', 100, 100, 'DISTRIBUTION', 'new'),
      entry('2', 'a', 'CREDIT', 80, 180, 'DISTRIBUTION', 'old'),
      entry('3', 'a', 'DEBIT', 90, 90, 'REDEMPTION'),
    ], batches);
    expect(expiringLots(state.get('a'), batches)).toEqual([{ batchId: 'new', amount: 90, expiresAt: batches.get('new') }]);
  });

  it('preserva a validade através de transferências e estornos de débito', () => {
    const state = replayWalletLots([
      entry('1', 'a', 'CREDIT', 100, 100, 'DISTRIBUTION', 'old'),
      entry('2', 'a', 'CREDIT', 80, 180, 'DISTRIBUTION', 'new'),
      entry('3', 'a', 'DEBIT', 120, 60, 'TRANSFER', null, 'transfer'),
      entry('4', 'b', 'CREDIT', 120, 120, 'TRANSFER', null, 'transfer'),
      entry('5', 'b', 'DEBIT', 40, 80, 'REDEMPTION'),
      entry('6', 'b', 'REVERSAL', 40, 120, 'REVERSAL', null, '5', '5'),
      entry('7', 'b', 'EXPIRE', 100, 20, 'EXPIRATION', 'old'),
    ], batches);
    expect(expiringLots(state.get('a'), batches)).toMatchObject([{ batchId: 'new', amount: 60 }]);
    expect(expiringLots(state.get('b'), batches)).toMatchObject([{ batchId: 'new', amount: 20 }]);
  });

  it('rejeita histórico ambíguo em vez de inventar um vencimento', () => {
    expect(() => replayWalletLots([entry('1', 'b', 'CREDIT', 10, 10, 'TRANSFER')], batches)).toThrow(/débito correspondente/);
  });
});
