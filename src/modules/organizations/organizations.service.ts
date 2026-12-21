import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ConversionRateService } from '../settings/conversion-rate.service';
import { UpdateOrganizationBrandingInput } from './dto/organization-branding.schema';
import { UpdateOrganizationInput } from './dto/update-organization.schema';
import { SAFE_ORGANIZATION_SELECT, SafeOrganization } from './safe-organization.util';

export interface OrganizationWithConversionRate extends SafeOrganization {
  conversionRate: { coinsPerReal: number; coinsPerRealScaled: number; effectiveSince: Date };
}

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversionRateService: ConversionRateService,
  ) {}

  async getById(organizationId: string): Promise<OrganizationWithConversionRate> {
    const [organization, rate] = await Promise.all([
      this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: SAFE_ORGANIZATION_SELECT,
      }),
      this.conversionRateService.getCurrentRateForOrganization(organizationId),
    ]);

    return {
      ...organization,
      conversionRate: {
        coinsPerReal: rate.coinsPerRealScaled / 100,
        coinsPerRealScaled: rate.coinsPerRealScaled,
        effectiveSince: rate.createdAt,
      },
    };
  }

  getBranding(organizationId: string) {
    return this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { logoDataUrl: true, accentColor: true },
    });
  }

  async updateBranding(organizationId: string, adminUserId: string, input: UpdateOrganizationBrandingInput, ip?: string) {
    return this.prisma.$transaction(async (tx) => {
      const admin = await tx.adminUser.findFirst({
        where: { id: adminUserId, organizationId, status: 'ACTIVE', role: 'OWNER' },
        select: { id: true },
      });
      if (!admin) throw new ForbiddenException();
      const result = await tx.organization.update({
        where: { id: organizationId },
        data: input,
        select: { logoDataUrl: true, accentColor: true },
      });
      await tx.auditLog.create({
        data: {
          organizationId, actorAdminUserId: adminUserId, action: 'ORGANIZATION_BRANDING_UPDATED',
          payload: { hasLogo: Boolean(result.logoDataUrl), accentColor: result.accentColor }, ip: ip ?? 'unknown',
        },
      });
      return result;
    });
  }

  async update(organizationId: string, input: UpdateOrganizationInput): Promise<OrganizationWithConversionRate> {
    await this.prisma.organization.update({
      where: { id: organizationId },
      data: input,
      select: SAFE_ORGANIZATION_SELECT,
    });

    // Reusa getById em vez de duplicar a busca da taxa — update() não mexe na taxa, só
    // devolve o snapshot completo (org + taxa vigente) de novo, mesmo shape de getById.
    return this.getById(organizationId);
  }
}
