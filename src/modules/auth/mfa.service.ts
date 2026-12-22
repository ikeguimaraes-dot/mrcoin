import { ConflictException, Injectable } from '@nestjs/common';
import * as QRCode from 'qrcode';
import { PrismaService } from '../../prisma/prisma.service';
import { decryptMfaSecret, encryptMfaSecret } from '../../common/crypto/mfa-crypto.util';
import { buildOtpauthUrl, generateTotpSecret, verifyTotpCode } from './totp.util';
import { InvalidMfaCodeException } from './exceptions/invalid-mfa-code.exception';
import { TOTP_ISSUER } from './auth.constants';

export interface MfaSetupResult {
  secret: string;
  otpauthUrl: string;
  qrCodeDataUrl: string;
}

/** mfaSecret (coluna já existente em AdminUser) é sempre lido/gravado criptografado. */
@Injectable()
export class MfaService {
  constructor(private readonly prisma: PrismaService) {}

  async setup(adminUserId: string): Promise<MfaSetupResult> {
    let admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: adminUserId } });
    if (admin.mfaEnabled) throw this.alreadyConfigured();
    if (admin.status !== 'ACTIVE' || admin.mustChangePassword) throw new InvalidMfaCodeException();

    // Reuse a pending enrollment when the browser reloads or retries a request.
    if (!admin.mfaSecret) {
      await this.prisma.adminUser.updateMany({
        where: { id: adminUserId, mfaEnabled: false, mfaSecret: null, status: 'ACTIVE', mustChangePassword: false },
        data: { mfaSecret: encryptMfaSecret(generateTotpSecret()) },
      });
      admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: adminUserId } });
    }
    if (admin.mfaEnabled) throw this.alreadyConfigured();
    if (!admin.mfaSecret || admin.status !== 'ACTIVE' || admin.mustChangePassword) throw new InvalidMfaCodeException();
    const secret = decryptMfaSecret(admin.mfaSecret);
    const otpauthUrl = buildOtpauthUrl(secret, admin.email, TOTP_ISSUER);
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);
    return { secret, otpauthUrl, qrCodeDataUrl };
  }

  async enable(adminUserId: string, code: string): Promise<void> {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: adminUserId } });
    if (admin.mfaEnabled) throw this.alreadyConfigured();
    await this.assertValidCode(admin, code);
    const result = await this.prisma.adminUser.updateMany({
      where: { id: adminUserId, mfaEnabled: false, mfaSecret: admin.mfaSecret, status: 'ACTIVE', mustChangePassword: false },
      data: { mfaEnabled: true },
    });
    if (result.count !== 1) throw this.alreadyConfigured();
  }

  async verify(adminUserId: string, code: string): Promise<void> {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: adminUserId } });
    if (!admin.mfaEnabled) throw new InvalidMfaCodeException();
    await this.assertValidCode(admin, code);
  }

  private async assertValidCode(admin: { mfaSecret: string | null; status: string; mustChangePassword: boolean }, code: string): Promise<void> {
    if (!admin.mfaSecret || admin.status !== 'ACTIVE' || admin.mustChangePassword) throw new InvalidMfaCodeException();
    if (!await verifyTotpCode(decryptMfaSecret(admin.mfaSecret), code)) throw new InvalidMfaCodeException();
  }

  private alreadyConfigured() {
    return new ConflictException({
      code: 'MFA_ALREADY_CONFIGURED',
      message: 'O autenticador já está configurado. Volte ao login e informe o código atual do aplicativo.',
    });
  }

}
