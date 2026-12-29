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
import {
  AdminJwtPayload,
  UserJwtPayload,
  PlatformAdminJwtPayload,
} from '../../common/guards/jwt-payload.types';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { CurrentPlatformAdmin } from '../platform-admin/decorators/current-platform-admin.decorator';
import { PlatformAdminAuth } from '../platform-admin/decorators/platform-admin-auth.decorator';
import { PlatformAdminModule } from '../platform-admin/platform-admin.module';
import { UsersModule } from '../users/users.module';
import {
  GoldService,
  profileInput,
  companyInput,
  withdrawInput,
  decisionInput,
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
}
@Controller('gold')
@UseGuards(UserJwtGuard)
class EmployeeGoldController {
  constructor(private gold: GoldService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() user: UserJwtPayload,
    @Query('organizationId', new ZodValidationPipe(z.string().min(1).max(64))) org: string,
  ) {
    return this.gold.wallet(user.sub, org);
  }
  @Post('profile')
  save(
    @CurrentUser() user: UserJwtPayload,
    @Body(new ZodValidationPipe(profileInput)) input: z.infer<typeof profileInput>,
  ) {
    return this.gold.save(user.sub, input);
  }
  @Post('withdrawals')
  request(
    @CurrentUser() user: UserJwtPayload,
    @Headers('idempotency-key') k: string | undefined,
    @Body(new ZodValidationPipe(withdrawInput)) input: z.infer<typeof withdrawInput>,
  ) {
    return this.gold.request(user.sub, k, input);
  }
}
@Controller('platform/gold')
class PaymentController {
  constructor(private gold: GoldService) {}
  @Get()
  @PlatformAdminAuth()
  @Header('Cache-Control', 'no-store')
  queue(@CurrentPlatformAdmin() user: PlatformAdminJwtPayload) {
    return this.gold.queue(user.sub);
  }
  @Post(':id')
  @PlatformAdminAuth()
  @Header('Cache-Control', 'no-store')
  decide(
    @CurrentPlatformAdmin() user: PlatformAdminJwtPayload,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(decisionInput)) input: z.infer<typeof decisionInput>,
  ) {
    return this.gold.decide(user.sub, id, input);
  }
}
@Module({
  imports: [UsersModule, PlatformAdminModule],
  controllers: [PaymentController, EmployeeGoldController, CompanyGoldController],
  providers: [GoldService],
})
export class GoldModule {}
