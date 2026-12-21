import { Body, Controller, Get, Patch, Req } from '@nestjs/common';
import { Request } from 'express';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { AdminJwtPayload } from '../../common/guards/jwt-payload.types';
import { OrganizationBrandingDto, UpdateOrganizationBrandingDto, updateBrandingSchema } from './dto/organization-branding.schema';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminRole } from '@prisma/client';
import { AdminAuth } from '../../common/decorators/admin-auth.decorator';
import { TenantOrganizationId } from '../../common/decorators/tenant-organization-id.decorator';
import { AuditAction } from '../../common/decorators/audit-action.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { OrganizationsService } from './organizations.service';
import { UpdateOrganizationDto, updateOrganizationSchema } from './dto/update-organization.schema';
import { OrganizationResponseDto } from './dto/organization-response.schema';

@ApiTags('organizations')
@Controller('organizations')
export class OrganizationsController {
  constructor(private readonly organizationsService: OrganizationsService) {}

  @Get('me')
  @AdminAuth()
  @ApiOperation({ summary: 'Dados da organização do chamador' })
  @ApiOkResponse({ type: OrganizationResponseDto })
  getMyOrganization(@TenantOrganizationId() organizationId: string) {
    return this.organizationsService.getById(organizationId);
  }

  @Get('me/branding')
  @AdminAuth()
  @ApiOperation({ summary: 'Identidade visual da empresa autenticada' })
  @ApiOkResponse({ type: OrganizationBrandingDto })
  getBranding(@TenantOrganizationId() organizationId: string) {
    return this.organizationsService.getBranding(organizationId);
  }

  @Patch('me/branding')
  @AdminAuth(AdminRole.OWNER)
  @ApiOperation({ summary: 'Atualiza logo e cor da empresa (OWNER)' })
  @ApiOkResponse({ type: OrganizationBrandingDto })
  updateBranding(
    @TenantOrganizationId() organizationId: string,
    @CurrentAdmin() admin: AdminJwtPayload,
    @Body(new ZodValidationPipe(updateBrandingSchema)) body: UpdateOrganizationBrandingDto,
    @Req() request: Request,
  ) {
    return this.organizationsService.updateBranding(organizationId, admin.sub, body, request.ip);
  }

  @Patch('me')
  @AdminAuth(AdminRole.OWNER)
  @AuditAction('ORGANIZATION_UPDATED')
  @ApiOperation({ summary: 'Atualiza nome/plano da organização (somente OWNER)' })
  @ApiOkResponse({ type: OrganizationResponseDto })
  updateMyOrganization(
    @TenantOrganizationId() organizationId: string,
    @Body(new ZodValidationPipe(updateOrganizationSchema)) body: UpdateOrganizationDto,
  ) {
    return this.organizationsService.update(organizationId, body);
  }
}
