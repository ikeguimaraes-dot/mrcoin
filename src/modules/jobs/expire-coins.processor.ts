import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { ExpireCoinsService } from './expire-coins.service';
import { QUEUE_EXPIRE_COINS } from './jobs.constants';

@Processor(QUEUE_EXPIRE_COINS)
export class ExpireCoinsProcessor extends WorkerHost {
  constructor(private readonly expiration: ExpireCoinsService) { super(); }
  async process(job: Job): Promise<void> {
    await this.expiration.run(new Date(), job.name === 'preview' ? false : undefined);
  }
}
