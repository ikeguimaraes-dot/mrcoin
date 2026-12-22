import { createHash } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { extractBearerToken } from '../../../common/guards/bearer-token.util';
import { MfaChallengeJwtPayload } from '../../../common/guards/jwt-payload.types';

const INVALID_TOKEN_RESPONSE = { code: 'UNAUTHORIZED', message: 'Token inválido ou expirado.' };

/** Só aceita mfaChallengeToken (type: 'mfa_challenge') — usado por POST /auth/mfa/verify. */
@Injectable()
export class MfaChallengeGuard implements CanActivate {
  constructor(private readonly jwtService: JwtService, private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const token = extractBearerToken(request);

    let payload: MfaChallengeJwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<MfaChallengeJwtPayload>(token);
    } catch {
      throw new UnauthorizedException(INVALID_TOKEN_RESPONSE);
    }

    if (payload.type !== 'mfa_challenge') {
      throw new UnauthorizedException(INVALID_TOKEN_RESPONSE);
    }

    const admin = await this.prisma.adminUser.findUnique({
      where: { id: payload.sub },
      select: { status: true, mustChangePassword: true, passwordHash: true },
    });
    if (!admin || admin.status !== 'ACTIVE' || admin.mustChangePassword ||
        (payload.type === 'mfa_challenge' && payload.passwordVersion !== createHash('sha256').update(admin.passwordHash).digest('hex'))) {
      throw new UnauthorizedException(INVALID_TOKEN_RESPONSE);
    }

    request.mfaChallengeAdminId = payload.sub;
    return true;
  }
}
