import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { isTrivialPassword, passwordContainsCpf, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../password-rules.util';

const credentials = z
  .object({
    cpf: z.string().regex(/^\d{11}$/, 'CPF deve conter 11 dígitos numéricos.'),
    password: z
      .string()
      .min(PASSWORD_MIN_LENGTH, `Senha deve ter pelo menos ${PASSWORD_MIN_LENGTH} caracteres.`)
      .max(PASSWORD_MAX_LENGTH, `Senha deve ter no máximo ${PASSWORD_MAX_LENGTH} caracteres.`),
  });

function validatePassword(data: z.infer<typeof credentials>, ctx: z.RefinementCtx) {
  if (isTrivialPassword(data.password)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['password'], message: 'Senha muito comum ou previsível.' });
  }
  if (passwordContainsCpf(data.password, data.cpf)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['password'], message: 'Senha não pode conter o CPF.' });
  }
}

export const verifySignupSchema = credentials.extend({
  code: z.string().regex(/^\d{6}$/, 'Código deve conter 6 dígitos numéricos.'),
}).superRefine(validatePassword);

export const employeeActivationSchema = credentials.extend({
  initialPassword: z.string().refine(value => value === '123456', 'Senha inicial inválida.'),
}).superRefine(validatePassword);
export class EmployeeActivationDto extends createZodDto(employeeActivationSchema) {}

export type VerifySignupInput = z.infer<typeof verifySignupSchema>;
export class VerifySignupDto extends createZodDto(verifySignupSchema) {}
