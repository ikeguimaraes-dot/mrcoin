import {
  Body,
  Controller,
  Get,
  Headers,
  Module,
  Param,
  Post,
  Query,
  UseGuards,
  Header,
} from '@nestjs/common';
import { z } from 'zod';
import { AdminRole } from '@prisma/client';
import { AdminAuth } from '../../common/decorators/admin-auth.decorator';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { TenantOrganizationId } from '../../common/decorators/tenant-organization-id.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserJwtGuard } from '../../common/guards/user-jwt.guard';
import { AdminJwtPayload, UserJwtPayload } from '../../common/guards/jwt-payload.types';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { UsersModule } from '../users/users.module';
import {
  GoldService,
  profileInput,
  companyInput,
  removeInput,
  awardInput,
  paidInput,
} from './gold.service';

@Controller('admin/gold')
class CompanyGoldController {
  constructor(private gold: GoldService) {}
  @Get()
  @AdminAuth(AdminRole.OWNER, AdminRole.MANAGER)
  list(@TenantOrganizationId() org: string, @CurrentAdmin() actor: AdminJwtPayload) {
    return this.gold.company(org, actor.sub);
  }
  @Post()
  @AdminAuth(AdminRole.OWNER, AdminRole.MANAGER)
  move(
    @TenantOrganizationId() org: string,
    @CurrentAdmin() actor: AdminJwtPayload,
    @Headers('idempotency-key') k: string | undefined,
    @Body(new ZodValidationPipe(companyInput)) input: z.infer<typeof companyInput>,
  ) {
    return this.gold.move(org, actor.sub, k, input);
  }
  @Post('recipient')
  @AdminAuth(AdminRole.OWNER, AdminRole.MANAGER)
  @Header('Cache-Control', 'private, no-store')
  details(
    @TenantOrganizationId() org: string,
    @CurrentAdmin() actor: AdminJwtPayload,
    @Body(new ZodValidationPipe(awardInput)) input: z.infer<typeof awardInput>,
  ) {
    return this.gold.details(org, actor.sub, input);
  }
  @Post('paid')
  @AdminAuth(AdminRole.OWNER, AdminRole.MANAGER)
  paid(
    @TenantOrganizationId() org: string,
    @CurrentAdmin() actor: AdminJwtPayload,
    @Body(new ZodValidationPipe(paidInput)) input: z.infer<typeof paidInput>,
  ) {
    return this.gold.paid(org, actor.sub, input);
  }
}
@Controller('gold')
@UseGuards(UserJwtGuard)
class EmployeeGoldController {
  constructor(private gold: GoldService) {}
  @Get('awards')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() user: UserJwtPayload,
    @Query('organizationId', new ZodValidationPipe(z.string().min(1).max(64))) org: string,
  ) {
    return this.gold.wallet(user.sub, org);
  }
  @Post('registration')
  save(
    @CurrentUser() user: UserJwtPayload,
    @Body(new ZodValidationPipe(profileInput)) input: z.infer<typeof profileInput>,
  ) {
    return this.gold.save(user.sub, input);
  }
  @Post('registration/remove')
  remove(
    @CurrentUser() user: UserJwtPayload,
    @Body(new ZodValidationPipe(removeInput)) input: z.infer<typeof removeInput>,
  ) {
    return this.gold.remove(user.sub, input);
  }
}
@Module({
  imports: [UsersModule],
  controllers: [EmployeeGoldController, CompanyGoldController],
  providers: [GoldService],
})
export class GoldModule {}
