import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  Optional,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { eq, lt } from 'drizzle-orm';
import {
  DynamicClientRegistrationDto,
  OAuthClient,
  AuthorizationCodeGrant,
} from './oauth.types.js';
import { appConfig } from '../config/env.config.js';
import { DrizzleService } from '../db/drizzle.service.js';
import * as schema from '../db/schema.js';

const DEFAULT_CLIENT_ID = 'nexus-default-mcp-client';
const DEFAULT_CLIENT_DTO: DynamicClientRegistrationDto = {
  client_name: 'Nexus Admin MCP Client',
  redirect_uris: [
    'http://localhost:3000/oauth/callback',
    'http://127.0.0.1:3000/oauth/callback',
    'http://localhost:3001/oauth/callback',
    'http://127.0.0.1:3001/oauth/callback',
    'http://localhost:6274/oauth/callback',
    'http://localhost:6274/oauth/callback/debug',
    'http://127.0.0.1:6274/oauth/callback',
    'http://127.0.0.1:6274/oauth/callback/debug',
    'https://oauth.pstmn.io/v1/callback',
  ],
  grant_types: ['authorization_code'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
  scope: 'mcp:read mcp:write',
};

@Injectable()
export class OAuth2Service implements OnModuleInit {
  private readonly logger = new Logger(OAuth2Service.name);
  private readonly jwtSecret = appConfig.jwtSecretOauth;
  private readonly clients = new Map<string, OAuthClient>();
  private readonly authCodes = new Map<string, AuthorizationCodeGrant>();

  constructor(@Optional() private readonly drizzle?: DrizzleService) {
    const defaultClient = this.buildClientObject(
      DEFAULT_CLIENT_DTO,
      DEFAULT_CLIENT_ID,
    );
    this.clients.set(DEFAULT_CLIENT_ID, defaultClient);
  }

  async onModuleInit() {
    if (!this.drizzle) return;
    try {
      await this.ensureDefaultClientPersisted();
      await this.drizzle.db
        .delete(schema.oauthAuthorizationCodes)
        .where(lt(schema.oauthAuthorizationCodes.expiresAt, new Date()));
    } catch (err) {
      this.logger.error(
        `Error inicializando persistencia OAuth2: ${(err as Error).message}`,
      );
    }
  }

  private buildClientObject(
    dto: DynamicClientRegistrationDto,
    customId?: string,
  ): OAuthClient {
    const redirectUris = dto.redirect_uris || dto.redirectUris;
    if (
      !redirectUris ||
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0
    ) {
      throw new BadRequestException({
        error: 'invalid_client_metadata',
        error_description: 'redirect_uris array is required',
        message: 'redirect_uris array is required',
      });
    }

    const clientId = customId || `client_${crypto.randomUUID()}`;
    const tokenAuthMethod =
      dto.token_endpoint_auth_method ||
      dto.tokenEndpointAuthMethod ||
      'none';
    const clientSecret =
      tokenAuthMethod !== 'none'
        ? crypto.randomBytes(32).toString('hex')
        : undefined;

    const clientName = dto.client_name || dto.clientName || 'Dynamic MCP Client';
    const grantTypes = dto.grant_types || dto.grantTypes || ['authorization_code'];
    const responseTypes = dto.response_types || dto.responseTypes || ['code'];
    const scope = dto.scope || 'mcp:read mcp:write';
    const createdAt = Date.now();

    return {
      client_id: clientId,
      ...(clientSecret
        ? {
            client_secret: clientSecret,
            client_secret_expires_at: 0,
          }
        : {}),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: tokenAuthMethod,
      scope,
      client_id_issued_at: Math.floor(createdAt / 1000),

      clientId,
      clientSecret,
      clientName,
      redirectUris,
      grantTypes,
      responseTypes,
      tokenEndpointAuthMethod: tokenAuthMethod,
      createdAt,
    };
  }

  private rowToOAuthClient(
    row: typeof schema.oauthClients.$inferSelect,
  ): OAuthClient {
    const createdAt = row.createdAt.getTime();
    return {
      client_id: row.clientId,
      ...(row.clientSecret
        ? {
            client_secret: row.clientSecret,
            client_secret_expires_at: 0,
          }
        : {}),
      client_name: row.clientName,
      redirect_uris: row.redirectUris,
      grant_types: row.grantTypes,
      response_types: row.responseTypes,
      token_endpoint_auth_method: row.tokenEndpointAuthMethod,
      scope: row.scope,
      client_id_issued_at: Math.floor(createdAt / 1000),

      clientId: row.clientId,
      clientSecret: row.clientSecret ?? undefined,
      clientName: row.clientName,
      redirectUris: row.redirectUris,
      grantTypes: row.grantTypes,
      responseTypes: row.responseTypes,
      tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
      createdAt,
    };
  }

  private async ensureDefaultClientPersisted(): Promise<OAuthClient> {
    const defaultClient = this.buildClientObject(
      DEFAULT_CLIENT_DTO,
      DEFAULT_CLIENT_ID,
    );
    if (!this.drizzle) {
      return defaultClient;
    }

    await this.drizzle.db
      .insert(schema.oauthClients)
      .values({
        clientId: defaultClient.clientId,
        clientSecret: defaultClient.clientSecret ?? null,
        clientName: defaultClient.clientName,
        redirectUris: defaultClient.redirectUris,
        grantTypes: defaultClient.grantTypes,
        responseTypes: defaultClient.responseTypes,
        tokenEndpointAuthMethod: defaultClient.tokenEndpointAuthMethod,
        scope: defaultClient.scope,
      })
      .onConflictDoUpdate({
        target: schema.oauthClients.clientId,
        set: {
          redirectUris: defaultClient.redirectUris,
        },
      });

    return defaultClient;
  }

  async registerClient(
    dto: DynamicClientRegistrationDto,
    customId?: string,
  ): Promise<OAuthClient> {
    const client = this.buildClientObject(dto, customId);
    this.clients.set(client.clientId, client);

    if (this.drizzle) {
      await this.drizzle.db.insert(schema.oauthClients).values({
        clientId: client.clientId,
        clientSecret: client.clientSecret ?? null,
        clientName: client.clientName,
        redirectUris: client.redirectUris,
        grantTypes: client.grantTypes,
        responseTypes: client.responseTypes,
        tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
        scope: client.scope,
      });
    }

    return client;
  }

  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    if (!clientId) return undefined;

    if (this.drizzle) {
      const [row] = await this.drizzle.db
        .select()
        .from(schema.oauthClients)
        .where(eq(schema.oauthClients.clientId, clientId));

      if (row) {
        return this.rowToOAuthClient(row);
      }
      if (clientId === DEFAULT_CLIENT_ID) {
        return this.ensureDefaultClientPersisted();
      }
      return undefined;
    }

    return this.clients.get(clientId);
  }

  isRedirectUriAllowed(client: OAuthClient, redirectUri: string): boolean {
    const isLocalhostUri = (uri: string): boolean => {
      try {
        const parsed = new URL(uri);
        return (
          parsed.hostname === 'localhost' ||
          parsed.hostname === '127.0.0.1' ||
          parsed.hostname === '::1' ||
          parsed.hostname === '[::1]'
        );
      } catch {
        return false;
      }
    };

    return (
      client.redirectUris.includes(redirectUri) ||
      Boolean(client.redirect_uris?.includes(redirectUri)) ||
      isLocalhostUri(redirectUri)
    );
  }

  async createAuthorizationCode(params: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod?: 'S256' | 'plain';
    userId: number;
    userEmail: string;
    userRole: string;
    scope?: string;
    resource?: string;
  }): Promise<string> {
    const client = await this.getClient(params.clientId);
    if (!client) {
      throw new BadRequestException({
        error: 'invalid_client',
        error_description: `Unknown client_id: ${params.clientId}`,
        message: `Unknown client_id: ${params.clientId}`,
      });
    }

    if (!this.isRedirectUriAllowed(client, params.redirectUri)) {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: `redirect_uri not registered: ${params.redirectUri}`,
        message: `redirect_uri not registered: ${params.redirectUri}`,
      });
    }

    if (!params.codeChallenge) {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: 'code_challenge is required in OAuth 2.1',
        message: 'code_challenge is required in OAuth 2.1',
      });
    }

    const code = `code_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAtMs = Date.now() + 10 * 60 * 1000;
    const method = params.codeChallengeMethod || 'S256';
    const scope = params.scope || 'mcp:read';

    if (this.drizzle) {
      await this.drizzle.db.insert(schema.oauthAuthorizationCodes).values({
        code,
        clientId: params.clientId,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        codeChallengeMethod: method,
        userId: params.userId,
        userEmail: params.userEmail,
        userRole: params.userRole,
        scope,
        resource: params.resource ?? null,
        expiresAt: new Date(expiresAtMs),
      });
    } else {
      const grant: AuthorizationCodeGrant = {
        code,
        clientId: params.clientId,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        codeChallengeMethod: method,
        userId: params.userId,
        userEmail: params.userEmail,
        userRole: params.userRole,
        scope,
        resource: params.resource,
        expiresAt: expiresAtMs,
      };
      this.authCodes.set(code, grant);
    }

    return code;
  }

  private verifyPKCE(
    codeVerifier: string,
    codeChallenge: string,
    method: 'S256' | 'plain',
  ): boolean {
    if (method === 'plain') {
      const vBuf = Buffer.from(codeVerifier);
      const cBuf = Buffer.from(codeChallenge);
      return vBuf.length === cBuf.length && crypto.timingSafeEqual(vBuf, cBuf);
    }

    const hash = crypto
      .createHash('sha256')
      .update(codeVerifier, 'ascii')
      .digest('base64url');
    const hBuf = Buffer.from(hash);
    const cBuf = Buffer.from(codeChallenge);
    return hBuf.length === cBuf.length && crypto.timingSafeEqual(hBuf, cBuf);
  }

  async exchangeAuthorizationCode(params: {
    clientId: string;
    clientSecret?: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    resource?: string;
  }) {
    const client = await this.getClient(params.clientId);
    if (!client) {
      throw new UnauthorizedException({
        error: 'invalid_client',
        error_description: `Client not found: ${params.clientId}`,
        message: `Client not found: ${params.clientId}`,
      });
    }

    let grant: AuthorizationCodeGrant | undefined;

    if (this.drizzle) {
      const [row] = await this.drizzle.db
        .delete(schema.oauthAuthorizationCodes)
        .where(eq(schema.oauthAuthorizationCodes.code, params.code))
        .returning();

      if (row) {
        grant = {
          code: row.code,
          clientId: row.clientId,
          redirectUri: row.redirectUri,
          codeChallenge: row.codeChallenge,
          codeChallengeMethod: row.codeChallengeMethod as 'S256' | 'plain',
          userId: row.userId,
          userEmail: row.userEmail,
          userRole: row.userRole,
          scope: row.scope,
          resource: row.resource ?? undefined,
          expiresAt: row.expiresAt.getTime(),
        };
      }
    } else {
      grant = this.authCodes.get(params.code);
      if (grant) {
        this.authCodes.delete(params.code);
      }
    }

    if (!grant) {
      throw new BadRequestException({
        error: 'invalid_grant',
        error_description: 'Invalid or expired authorization code',
        message: 'Invalid or expired authorization code',
      });
    }

    if (Date.now() > grant.expiresAt) {
      throw new BadRequestException({
        error: 'invalid_grant',
        error_description: 'Authorization code has expired',
        message: 'Authorization code has expired',
      });
    }

    if (grant.clientId !== params.clientId) {
      throw new BadRequestException({
        error: 'invalid_grant',
        error_description: 'Client ID mismatch',
        message: 'Client ID mismatch',
      });
    }

    if (grant.redirectUri !== params.redirectUri) {
      throw new BadRequestException({
        error: 'invalid_grant',
        error_description: 'Redirect URI mismatch',
        message: 'Redirect URI mismatch',
      });
    }

    if (client.tokenEndpointAuthMethod !== 'none') {
      if (!params.clientSecret || !client.clientSecret) {
        throw new UnauthorizedException({
          error: 'invalid_client',
          error_description: 'Invalid client credentials',
          message: 'Invalid client credentials',
        });
      }
      const paramBuf = Buffer.from(params.clientSecret, 'utf-8');
      const clientBuf = Buffer.from(client.clientSecret, 'utf-8');
      if (
        paramBuf.length !== clientBuf.length ||
        !crypto.timingSafeEqual(paramBuf, clientBuf)
      ) {
        throw new UnauthorizedException({
          error: 'invalid_client',
          error_description: 'Invalid client credentials',
          message: 'Invalid client credentials',
        });
      }
    }

    if (!params.codeVerifier) {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: 'code_verifier is required in OAuth 2.1',
        message: 'code_verifier is required in OAuth 2.1',
      });
    }

    const isPkceValid = this.verifyPKCE(
      params.codeVerifier,
      grant.codeChallenge,
      grant.codeChallengeMethod,
    );
    if (!isPkceValid) {
      throw new BadRequestException({
        error: 'invalid_grant',
        error_description: 'Invalid PKCE code_verifier',
        message: 'Invalid PKCE code_verifier',
      });
    }

    const payload = {
      sub: String(grant.userId),
      email: grant.userEmail,
      role: grant.userRole,
      client_id: grant.clientId,
      scope: grant.scope,
      aud: grant.resource || params.resource || 'nexus-mcp-server',
      iss: appConfig.baseUrl,
    };

    const accessToken = jwt.sign(payload, this.jwtSecret, { expiresIn: '2h' });

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 7200,
      scope: grant.scope,
    };
  }

  verifyAccessToken(token: string): jwt.JwtPayload {
    try {
      return jwt.verify(token, this.jwtSecret) as jwt.JwtPayload;
    } catch {
      throw new UnauthorizedException('Invalid or expired Bearer token');
    }
  }

  getServerMetadata(issuerBaseUrl: string) {
    return {
      issuer: issuerBaseUrl,
      authorization_endpoint: `${issuerBaseUrl}/oauth/authorize`,
      token_endpoint: `${issuerBaseUrl}/oauth/token`,
      registration_endpoint: `${issuerBaseUrl}/oauth/register`,
      token_endpoint_auth_methods_supported: [
        'none',
        'client_secret_post',
        'client_secret_basic',
      ],
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256', 'plain'],
      scopes_supported: ['mcp:read', 'mcp:write', 'openid', 'profile'],
      resource_indicators_supported: true,
      service_documentation: `${issuerBaseUrl}/docs`,
    };
  }

  getResourceMetadata(issuerBaseUrl: string) {
    return {
      resource: `${issuerBaseUrl}/mcp`,
      authorization_servers: [issuerBaseUrl],
      scopes_supported: ['mcp:read', 'mcp:write'],
      bearer_methods_supported: ['header'],
      resource_documentation: `${issuerBaseUrl}/docs`,
    };
  }
}
