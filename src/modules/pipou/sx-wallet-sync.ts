import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import { decryptCpf } from '../../common/crypto/cpf-crypto.util';
import { Env } from '../../config/env.schema';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class SxWalletSync implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SxWalletSync.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService<Env, true>) {}

  onApplicationBootstrap() {
    if (this.config.get('NODE_ENV') !== 'production') return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 60000);
    this.timer.unref();
  }

  onApplicationShutdown() {
    clearInterval(this.timer);
  }

  async refresh() {
    const endpoint = this.config.get('PIPOU_DIRECTORY_URL', { infer: true });
    const anon = this.config.get('PIPOU_DIRECTORY_ANON_KEY', { infer: true });
    const key = this.config.get('PIPOU_DIRECTORY_KEY', { infer: true });
    if (this.running || !endpoint || !anon || !key) return;
    this.running = true;
    try {
      const url = new URL('sx-wallets', endpoint);
      if (url.href !== 'https://nasvczssqtuasudpvkum.supabase.co/functions/v1/sx-wallets') throw Error();
      const observedAt = new Date().toISOString();
      const org = await this.prisma.organization.findFirst({
        where: { cnpj: '62918852000110', status: 'ACTIVE' },
        select: { memberships: {
          where: { type: 'EMPLOYEE', status: 'ACTIVE', departedAt: null, user: { status: { not: 'DELETED' } } },
          select: { externalRef: true, wallet: { select: { cachedBalance: true } }, user: { select: { cpfEncrypted: true } } },
        } },
      });
      if (!org) {
        this.logger.warn('SX wallet sync: no active organization');
        return;
      }
      const wallets = org.memberships.flatMap(m => {
        if (!m.wallet) return [];
        const id = m.externalRef?.startsWith('pipou:') ? m.externalRef.slice(6) : null;
        const cpf = decryptCpf(m.user.cpfEncrypted).replace(/\D/g, '');
        if (cpf.length !== 11) return [];
        // Time-bound matching, without transmitting raw CPF or internal user IDs.
        const tag = createHmac('sha256', key).update('sx-wallet:' + observedAt + ':' + cpf).digest('hex');
        return [{ id, tag, amount: m.wallet.cachedBalance }];
      });
      const res = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + anon, 'x-mrcoin-directory-key': key },
        body: JSON.stringify({ observedAt, wallets }),
      });
      if (!res.ok) throw Error();
    } catch {
      this.logger.warn('SX wallet sync failed. Retrying next minute.');
    } finally {
      this.running = false;
    }
  }
}
