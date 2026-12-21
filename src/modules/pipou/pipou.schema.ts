import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { recognitionMessageSchema } from '../distributions/dto/create-distribution.schema';

export const directoryQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export class DirectoryQueryDto extends createZodDto(directoryQuerySchema) {}
export type DirectoryQuery = z.infer<typeof directoryQuerySchema>;

const employeeSchema = z.object({
  id: z.string().uuid(), name: z.string(), jobTitle: z.string(),
  department: z.string().nullable(), unit: z.string(), canReward: z.boolean(),
});
export const directoryResponseSchema = z.object({
  matched: z.boolean(),
  company: z.object({ name: z.string(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable() }).optional(),
  items: z.array(employeeSchema),
  total: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable().optional(),
});
export class DirectoryResponseDto extends createZodDto(directoryResponseSchema) {}

export const employeeIdentitySchema = z.object({
  id: z.string().uuid(), name: z.string().min(1), cpf: z.string().regex(/^\d{11}$/),
});

export const rewardEmployeeSchema = z.object({
  amount: z.number().int().positive().max(2147483647),
  organizationValueId: z.string().min(1),
  message: recognitionMessageSchema,
});
export type RewardEmployeeInput = z.infer<typeof rewardEmployeeSchema>;
export class RewardEmployeeDto extends createZodDto(rewardEmployeeSchema) {}

export const MAX_GROUP_REWARD_EMPLOYEES = 50;
export const rewardGroupSchema = rewardEmployeeSchema.extend({
  employeeIds: z.array(z.string().uuid()).min(2).max(MAX_GROUP_REWARD_EMPLOYEES),
}).refine(
  ({ employeeIds, amount }) => new Set(employeeIds).size === employeeIds.length && amount * employeeIds.length <= 2147483647,
  { message: 'Seleção duplicada ou total de coins acima do limite.' },
);
export type RewardGroupInput = z.infer<typeof rewardGroupSchema>;
export class RewardGroupDto extends createZodDto(rewardGroupSchema) {}
