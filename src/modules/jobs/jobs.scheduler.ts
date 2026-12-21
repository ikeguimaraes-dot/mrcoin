import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  CRON_CREDIT_COURSE_COMPLETIONS,
  CRON_EXPIRE_COINS,
  QUEUE_EXPIRE_COINS,
  SCHEDULER_ID_EXPIRE_COINS,
  CRON_RECONCILE_BALANCES,
  CRON_VERIFY_HASH_CHAIN,
  QUEUE_CREDIT_COURSE_COMPLETIONS,
  QUEUE_RECONCILE_BALANCES,
  QUEUE_VERIFY_HASH_CHAIN,
  SCHEDULER_ID_CREDIT_COURSE_COMPLETIONS,
  SCHEDULER_ID_RECONCILE_BALANCES,
  SCHEDULER_ID_VERIFY_HASH_CHAIN,
} from './jobs.constants';

/** Registra os agendamentos repetíveis no Redis — upsert idempotente a cada boot da API. */
@Injectable()
export class JobsScheduler implements OnModuleInit {
  constructor(
    @InjectQueue(QUEUE_EXPIRE_COINS) private readonly expirationQueue: Queue,
    @InjectQueue(QUEUE_RECONCILE_BALANCES) private readonly reconcileQueue: Queue,
    @InjectQueue(QUEUE_VERIFY_HASH_CHAIN) private readonly verifyQueue: Queue,
    @InjectQueue(QUEUE_CREDIT_COURSE_COMPLETIONS) private readonly creditCourseCompletionsQueue: Queue,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.expirationQueue.upsertJobScheduler(
      SCHEDULER_ID_EXPIRE_COINS,
      { pattern: CRON_EXPIRE_COINS },
      { name: QUEUE_EXPIRE_COINS, opts: { attempts: 3, backoff: { type: 'exponential', delay: 60000 } } },
    );
    if (process.env.COIN_EXPIRATION_ENABLED !== 'true') {
      const date = new Date().toISOString().slice(0, 10);
      await this.expirationQueue.add('preview', {}, {
        jobId: `expire-preview-${date}`,
        removeOnComplete: { age: 172800 },
      });
    }
    await this.reconcileQueue.upsertJobScheduler(
      SCHEDULER_ID_RECONCILE_BALANCES,
      { pattern: CRON_RECONCILE_BALANCES },
      { name: QUEUE_RECONCILE_BALANCES },
    );

    await this.verifyQueue.upsertJobScheduler(
      SCHEDULER_ID_VERIFY_HASH_CHAIN,
      { pattern: CRON_VERIFY_HASH_CHAIN },
      { name: QUEUE_VERIFY_HASH_CHAIN },
    );

    await this.creditCourseCompletionsQueue.upsertJobScheduler(
      SCHEDULER_ID_CREDIT_COURSE_COMPLETIONS,
      { pattern: CRON_CREDIT_COURSE_COMPLETIONS },
      { name: QUEUE_CREDIT_COURSE_COMPLETIONS },
    );
  }
}
