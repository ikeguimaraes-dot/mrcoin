import { BadRequestException, Body, Controller, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminRole } from '@prisma/client';
import { AdminAuth } from '../../common/decorators/admin-auth.decorator';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { TenantOrganizationId } from '../../common/decorators/tenant-organization-id.decorator';
import { AuditAction } from '../../common/decorators/audit-action.decorator';
import { AdminJwtPayload } from '../../common/guards/jwt-payload.types';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { DistributeIndividualResponseDto } from '../distributions/dto/distribution-item-response.schema';
import { DirectoryQueryDto, DirectoryResponseDto, directoryQuerySchema, RewardEmployeeDto, rewardEmployeeSchema } from './pipou.schema';
import { PipouService } from './pipou.service';

@ApiTags('pipou')
@Controller('admin/pipou/employees')
export class PipouController {
  constructor(private readonly pipou: PipouService) {}

  @Get()
  @AdminAuth()
  @ApiOperation({ summary: 'Colaboradores ativos da empresa autenticada, vinculada pelo CNPJ' })
  @ApiOkResponse({ type: DirectoryResponseDto })
  list(
    @TenantOrganizationId() organizationId: string,
    @CurrentAdmin() admin: AdminJwtPayload,
    @Query(new ZodValidationPipe(directoryQuerySchema)) query: DirectoryQueryDto,
  ) {
    return this.pipou.list(organizationId, admin.sub, query);
  }

  @Post(':employeeId/reward')
  @AdminAuth(AdminRole.OWNER, AdminRole.MANAGER)
  @AuditAction('DISTRIBUTION_CREATED')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Premia colaborador ativo da empresa usando o fluxo financeiro de distribuição' })
  @ApiCreatedResponse({ type: DistributeIndividualResponseDto })
  reward(
    @TenantOrganizationId() organizationId: string,
    @CurrentAdmin() admin: AdminJwtPayload,
    @Param('employeeId') employeeId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(rewardEmployeeSchema)) input: RewardEmployeeDto,
  ) {
    if (!key || !z.string().uuid().safeParse(key).success || !z.string().uuid().safeParse(employeeId).success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Identificador de colaborador ou operação inválido.' });
    }
    return this.pipou.reward(organizationId, admin.sub, employeeId, input, key);
  }
}
