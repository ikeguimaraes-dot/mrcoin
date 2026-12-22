import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { acceptInviteSchema } from '../../organizations/dto/accept-invite.schema';
import { isTrivialPassword } from '../../users/password-rules.util';

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export type LoginInput = z.infer<typeof loginSchema>;
export class AdminLoginDto extends createZodDto(loginSchema) {}

export const firstPasswordSchema = loginSchema.extend({
  newPassword: acceptInviteSchema.shape.password.max(128).refine(value => !isTrivialPassword(value), 'Escolha uma senha pessoal que não seja comum.'),
}).refine(data => data.newPassword !== data.password, { path: ['newPassword'], message: 'A nova senha deve ser diferente da senha inicial.' });
export type FirstPasswordInput = z.infer<typeof firstPasswordSchema>;
export class FirstPasswordDto extends createZodDto(firstPasswordSchema) {}
