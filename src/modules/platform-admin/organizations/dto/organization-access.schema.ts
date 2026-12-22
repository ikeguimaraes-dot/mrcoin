import { AdminRole } from '@prisma/client';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { adminProfileSchema } from '../../../auth/dto/admin-summary.schema';
import { acceptInviteSchema } from '../../../organizations/dto/accept-invite.schema';

export const createOrganizationAdminSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: acceptInviteSchema.shape.password.max(128),
  role: z.nativeEnum(AdminRole),
});

export type CreateOrganizationAdminInput = z.infer<typeof createOrganizationAdminSchema>;
export class CreateOrganizationAdminDto extends createZodDto(createOrganizationAdminSchema) {}

const pendingInviteSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z.nativeEnum(AdminRole),
  expiresAt: z.string().datetime(),
});

export const organizationAccessSchema = z.object({
  admins: z.array(adminProfileSchema),
  pendingInvites: z.array(pendingInviteSchema),
});

export class OrganizationAccessDto extends createZodDto(organizationAccessSchema) {}

export const resetInitialAdminPasswordSchema = z.object({
  password: z.union([z.literal("123456"), acceptInviteSchema.shape.password.max(128)]),
});
export class ResetInitialAdminPasswordDto extends createZodDto(resetInitialAdminPasswordSchema) {}
