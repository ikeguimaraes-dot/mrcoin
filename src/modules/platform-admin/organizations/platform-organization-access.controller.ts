import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import { PlatformAdminJwtPayload } from '../../../common/guards/jwt-payload.types';
import { PlatformAdminAuth } from '../decorators/platform-admin-auth.decorator';
import { CurrentPlatformAdmin } from '../decorators/current-platform-admin.decorator';
import { AdminProfileDto } from '../../auth/dto/admin-summary.schema';
import { CreateOrganizationAdminDto, createOrganizationAdminSchema, OrganizationAccessDto, ResetInitialAdminPasswordDto, resetInitialAdminPasswordSchema } from './dto/organization-access.schema';
import { PlatformOrganizationAccessService } from './platform-organization-access.service';

@ApiTags('platform-organization-access')
@Controller('platform/organizations/:organizationId/admin-users')
@PlatformAdminAuth()
export class PlatformOrganizationAccessController {
  constructor(private readonly accessService: PlatformOrganizationAccessService) {}

  @Get()
  @ApiOperation({ summary: 'Lista acessos administrativos e convites pendentes da empresa' })
  @ApiOkResponse({ type: OrganizationAccessDto })
  list(@Param('organizationId') organizationId: string) {
    return this.accessService.list(organizationId);
  }

  @Post(':adminId/initial-password')
  @ApiOperation({ summary: 'Reemite a senha inicial de um administrador que ainda não ativou o acesso' })
  @ApiCreatedResponse({ type: AdminProfileDto })
  resetInitialPassword(
    @Param('organizationId') organizationId: string,
    @Param('adminId') adminId: string,
    @Body(new ZodValidationPipe(resetInitialAdminPasswordSchema)) body: ResetInitialAdminPasswordDto,
    @CurrentPlatformAdmin() platformAdmin: PlatformAdminJwtPayload,
    @Req() request: Request,
  ) {
    return this.accessService.resetInitialPassword(platformAdmin.sub, organizationId, adminId, body.password, request.ip);
  }

  @Post()
  @ApiOperation({ summary: 'Cadastra login administrativo na empresa, com senha inicial' })
  @ApiCreatedResponse({ type: AdminProfileDto })
  create(
    @Param('organizationId') organizationId: string,
    @Body(new ZodValidationPipe(createOrganizationAdminSchema)) body: CreateOrganizationAdminDto,
    @CurrentPlatformAdmin() platformAdmin: PlatformAdminJwtPayload,
    @Req() request: Request,
  ) {
    return this.accessService.create(platformAdmin.sub, organizationId, body, request.ip);
  }
}
