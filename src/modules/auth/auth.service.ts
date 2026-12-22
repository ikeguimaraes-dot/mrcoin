import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { AdminUser } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { hashPassword, verifyPassword } from './password.util';
import { RequestMeta, TokenPair, TokenService } from './token.service';
import { MfaService } from './mfa.service';
import { InvalidCredentialsException } from './exceptions/invalid-credentials.exception';
import { FirstPasswordInput } from './dto/login.schema';
import { MFA_MANDATORY_ROLES } from './auth.constants';

export type LoginResult =
  | { status: 'PASSWORD_CHANGE_REQUIRED' }
  | { status: 'MFA_REQUIRED'; mfaChallengeToken: string }
  | { status: 'MFA_SETUP_REQUIRED'; mfaChallengeToken: string }
  | ({ status: 'OK' } & TokenPair);

/** Orquestra login/refresh/logout — regra de negócio pura, delega tokens ao TokenService. */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokenService: TokenService,
    private readonly mfaService: MfaService,
  ) {}

  async login(email: string, password: string, meta: RequestMeta = {}): Promise<LoginResult> {
    const admin = await this.prisma.adminUser.findUnique({ where: { email: email.toLowerCase() } });

    if (!admin) {
      this.logger.warn(`Tentativa de login com e-mail desconhecido: ${email}`);
      throw new InvalidCredentialsException();
    }

    const passwordValid = await verifyPassword(admin.passwordHash, password);

    if (!passwordValid || admin.status !== 'ACTIVE') {
      await this.prisma.auditLog.create({
        data: {
          organizationId: admin.organizationId,
          actorAdminUserId: admin.id,
          action: 'LOGIN_FAILED',
          payload: { reason: 'INVALID_PASSWORD' },
          ip: meta.ip ?? 'unknown',
        },
      });
      throw new InvalidCredentialsException();
    }

    if (admin.mustChangePassword) {
      this.assertInitialPasswordNotExpired(admin);
      return { status: 'PASSWORD_CHANGE_REQUIRED' };
    }
    return this.nextLoginStep(admin, meta);
  }

  async changeInitialPassword(input: FirstPasswordInput, meta: RequestMeta = {}): Promise<LoginResult> {
    const admin = await this.prisma.adminUser.findUnique({ where: { email: input.email.toLowerCase() } });
    if (!admin || admin.status !== 'ACTIVE' || !admin.mustChangePassword ||
        !await verifyPassword(admin.passwordHash, input.password)) {
      throw new InvalidCredentialsException();
    }
    this.assertInitialPasswordNotExpired(admin);
    const passwordHash = await hashPassword(input.newPassword);
    const updated = await this.prisma.$transaction(async tx => {
      const result = await tx.adminUser.updateMany({
        where: {
          id: admin.id, passwordHash: admin.passwordHash, mustChangePassword: true, status: 'ACTIVE',
          OR: [{ initialPasswordExpiresAt: null }, { initialPasswordExpiresAt: { gt: new Date() } }],
        },
        data: { passwordHash, mustChangePassword: false, initialPasswordExpiresAt: null, ...(admin.mfaEnabled ? {} : { mfaSecret: null }) },
      });
      if (result.count !== 1) throw new InvalidCredentialsException();
      await tx.refreshToken.updateMany({ where: { adminUserId: admin.id, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.auditLog.create({
        data: { organizationId: admin.organizationId, actorAdminUserId: admin.id, action: 'ADMIN_INITIAL_PASSWORD_CHANGED', payload: {}, ip: meta.ip ?? 'unknown' },
      });
      return tx.adminUser.findUniqueOrThrow({ where: { id: admin.id } });
    });
    return this.nextLoginStep(updated, meta);
  }

  private assertInitialPasswordNotExpired(admin: AdminUser) {
    if (admin.initialPasswordExpiresAt && admin.initialPasswordExpiresAt <= new Date()) {
      throw new ForbiddenException({
        code: 'INITIAL_PASSWORD_EXPIRED',
        message: 'A senha inicial expirou. Solicite uma nova ao responsável pela empresa.',
      });
    }
  }

  private async nextLoginStep(admin: AdminUser, meta: RequestMeta): Promise<LoginResult> {
    if (admin.mfaEnabled) {
      return {
        status: 'MFA_REQUIRED',
        mfaChallengeToken: await this.tokenService.issueMfaChallengeToken(admin.id, admin.passwordHash),
      };
    }

    if (MFA_MANDATORY_ROLES.includes(admin.role)) {
      return {
        status: 'MFA_SETUP_REQUIRED',
        mfaChallengeToken: await this.tokenService.issueMfaChallengeToken(admin.id, admin.passwordHash),
      };
    }

    await this.recordLoginSuccess(admin, meta.ip);
    const tokens = await this.tokenService.issueTokenPair(admin, meta);
    return { status: 'OK', ...tokens };
  }

  async completeMfaLogin(adminUserId: string, code: string, meta: RequestMeta = {}): Promise<TokenPair> {
    await this.mfaService.verify(adminUserId, code);
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: adminUserId } });
    await this.recordLoginSuccess(admin, meta.ip);
    return this.tokenService.issueTokenPair(admin, meta);
  }

  async completeMfaSetup(adminUserId: string, code: string, meta: RequestMeta = {}): Promise<TokenPair> {
    await this.mfaService.enable(adminUserId, code);
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: adminUserId } });
    await this.recordLoginSuccess(admin, meta.ip);
    return this.tokenService.issueTokenPair(admin, meta);
  }

  refresh(refreshToken: string, meta: RequestMeta = {}): Promise<TokenPair> {
    return this.tokenService.rotateRefreshToken(refreshToken, meta);
  }

  logout(refreshToken: string): Promise<void> {
    return this.tokenService.revokeRefreshToken(refreshToken);
  }

  private async recordLoginSuccess(admin: AdminUser, ip?: string): Promise<void> {
    await Promise.all([
      this.prisma.adminUser.update({ where: { id: admin.id }, data: { lastLoginAt: new Date() } }),
      this.prisma.auditLog.create({
        data: {
          organizationId: admin.organizationId,
          actorAdminUserId: admin.id,
          action: 'LOGIN_SUCCESS',
          payload: {},
          ip: ip ?? 'unknown',
        },
      }),
    ]);
  }
}
