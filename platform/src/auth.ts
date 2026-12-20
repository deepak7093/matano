import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTPayload } from "jose";
import { Problem, type Principal } from "./domain.js";

export interface Identity {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  mfa?: boolean;
}
export interface Auth {
  identity(token: string): Promise<Identity>;
  tenant(token: string): Promise<Principal>;
  issue(principal: Principal): Promise<string>;
}
export function bearer(header?: string) {
  if (!header?.startsWith("Bearer ")) throw new Problem(401, "authentication_required");
  return header.slice(7);
}
export function jwtAuth(config: {
  identityIssuer: string;
  identityAudience: string;
  platformIssuer: string;
  platformJwks: string;
  installationId?: string;
  sign: (payload: JWTPayload) => Promise<string>;
}): Auth {
  const identityKeys = createRemoteJWKSet(new URL(`${config.identityIssuer}/.well-known/jwks.json`));
  const tenantKeys = createRemoteJWKSet(new URL(config.platformJwks));
  return {
    async identity(token) {
      const { payload } = await jwtVerify(token, identityKeys, {
        issuer: config.identityIssuer,
        audience: config.identityAudience,
        algorithms: ["RS256"],
        requiredClaims: ["sub", "exp", "iat"],
      });
      if (!payload.sub) throw new Problem(401, "invalid_identity");
      return {
        sub: payload.sub,
        email: payload.email as string,
        emailVerified: payload.email_verified === true,
        mfa: Array.isArray(payload.amr) && payload.amr.includes("mfa"),
      };
    },
    async tenant(token) {
      if (!config.installationId) throw new Problem(503, "installation_not_configured");
      const { payload } = await jwtVerify(token, tenantKeys, {
        issuer: config.platformIssuer,
        audience: config.installationId,
        algorithms: ["RS256"],
        requiredClaims: ["sub", "exp", "iat"],
      });
      if (
        !payload.sub ||
        typeof payload.tenantId !== "string" ||
        payload.installationId !== config.installationId ||
        !Array.isArray(payload.permissions)
      )
        throw new Problem(401, "invalid_tenant_token");
      return {
        userId: payload.sub,
        tenantId: payload.tenantId,
        installationId: config.installationId,
        permissions: payload.permissions as Principal["permissions"],
      };
    },
    issue: (principal) =>
      config.sign({
        sub: principal.userId,
        tenantId: principal.tenantId,
        installationId: principal.installationId,
        permissions: principal.permissions,
        iss: config.platformIssuer,
        aud: principal.installationId,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
  };
}
