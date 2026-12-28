import { drawSector } from './sector-draw.util';
import { SPIN_RESERVED_AMOUNT, SPIN_SECTORS } from './spins.constants';

describe('drawSector', () => {
  it('mantém a ordem dos oito setores e o teto da reserva', () => {
    expect(SPIN_SECTORS).toEqual([400, 300, 150, 100, 100, 50, 50, 50]);
    expect(SPIN_RESERVED_AMOUNT).toBe(400);
  });

  it('sempre devolve um sectorIndex válido (0-7) com o valor certo do setor', () => {
    for (let i = 0; i < 200; i += 1) {
      const { sectorIndex, coinsAwarded } = drawSector();
      expect(sectorIndex).toBeGreaterThanOrEqual(0);
      expect(sectorIndex).toBeLessThan(SPIN_SECTORS.length);
      expect(coinsAwarded).toBe(SPIN_SECTORS[sectorIndex]);
    }
  });

  it('distribuição estatística coerente ao longo de muitos giros — cada setor ~1/8, cada valor conforme sua frequência', () => {
    const N = 8000;
    const countByValue = new Map<number, number>();

    for (let i = 0; i < N; i += 1) {
      const { coinsAwarded } = drawSector();
      countByValue.set(coinsAwarded, (countByValue.get(coinsAwarded) ?? 0) + 1);
    }

    // Tolerância generosa (±25% relativo) — a N=8000 isso é várias dezenas de desvios-padrão
    // de folga, então só falha se o sorteio estiver genuinamente enviesado, não por acaso.
    const expected = { 50: 0.375, 100: 0.25, 150: 0.125, 300: 0.125, 400: 0.125 };
    for (const [value, probability] of Object.entries(expected)) {
      const count = countByValue.get(Number(value)) ?? 0;
      const expectedCount = N * probability;
      const tolerance = expectedCount * 0.25;
      expect(count).toBeGreaterThan(expectedCount - tolerance);
      expect(count).toBeLessThan(expectedCount + tolerance);
    }

    // Nenhum valor fora dos 5 esperados.
    expect(new Set(countByValue.keys())).toEqual(new Set([50, 100, 150, 300, 400]));
  });
});
