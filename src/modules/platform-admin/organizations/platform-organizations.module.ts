import { Module } from '@nestjs/common';
import { PlatformAdminModule } from '../platform-admin.module';
import { SettingsModule } from '../../settings/settings.module';
import { PlatformOrganizationsController } from './platform-organizations.controller';
import { PlatformOrganizationAccessController } from './platform-organization-access.controller';
import { PlatformOrganizationAccessService } from './platform-organization-access.service';
import { PlatformOrganizationsService } from './platform-organizations.service';

@Module({
  imports: [PlatformAdminModule, SettingsModule],
  controllers: [PlatformOrganizationsController, PlatformOrganizationAccessController],
  providers: [PlatformOrganizationsService, PlatformOrganizationAccessService],
})
export class PlatformOrganizationsModule {}
