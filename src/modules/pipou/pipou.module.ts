import { Module } from '@nestjs/common';
import { DistributionsModule } from '../distributions/distributions.module';
import { PipouController } from './pipou.controller';
import { PipouService } from './pipou.service';

@Module({
  imports: [DistributionsModule],
  controllers: [PipouController],
  providers: [PipouService],
  exports: [PipouService],
})
export class PipouModule {}
