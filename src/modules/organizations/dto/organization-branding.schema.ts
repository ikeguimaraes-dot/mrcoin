import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const logoSchema = z.string().max(85000).refine((value) => {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match?.[2]) return false;
  const bytes = Buffer.from(match[2], 'base64');
  if (match[1] === 'png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (match[1] === 'jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  return bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
}, 'Escolha uma imagem PNG, JPEG ou WebP válida.');

const brandingSchema = z.object({
  logoDataUrl: logoSchema.nullable(),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable(),
});

export class OrganizationBrandingDto extends createZodDto(brandingSchema) {}
export const updateBrandingSchema = brandingSchema.partial().refine(
  (value) => value.logoDataUrl !== undefined || value.accentColor !== undefined,
  'Informe o logo ou a cor.',
);
export class UpdateOrganizationBrandingDto extends createZodDto(brandingSchema.partial()) {}
export type UpdateOrganizationBrandingInput = z.infer<typeof updateBrandingSchema>;
