import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { DEFAULT_BATCH_VALIDITY_MONTHS } from '../../../batches/batches.constants';
import { coinBatchItemSchema } from '../../../batches/dto/coin-batch-response.schema';

const MAX_DATABASE_INTEGER = 2147483647;

export const manualCreditSchema = z.object({
  totalCoins: z.number().int().positive().max(MAX_DATABASE_INTEGER),
  validityMonths: z.number().int().min(1).max(60).default(DEFAULT_BATCH_VALIDITY_MONTHS),
  expectedPriceInCents: z.number().int().positive().max(MAX_DATABASE_INTEGER),
  paymentReference: z.string().trim().min(3).max(250),
});

export type ManualCreditInput = z.infer<typeof manualCreditSchema>;
export class ManualCreditDto extends createZodDto(manualCreditSchema) {}
export class ManualCreditResponseDto extends createZodDto(coinBatchItemSchema) {}
