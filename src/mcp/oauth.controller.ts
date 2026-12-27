import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Req,
  Res,
  HttpStatus,
  HttpCode,
  BadRequestException,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { OAuth2Service } from './oauth.service.js';
import { AuthService } from '../auth/auth.service.js';
import { DynamicClientRegistrationDto, OAuthClient } from './oauth.types.js';
import { escapeHtml, resolveBaseUrl } from './mcp-http.util.js';

@Controller()
export class OAuth2Controller {
  private readonly logger = new Logger(OAuth2Controller.name);

  constructor(
    private readonly oauth2Service: OAuth2Service,
    private readonly authService: AuthService,
  ) {}

  @Get('.well-known/oauth-authorization-server')
  getOAuthServerMetadata(@Req() req: Request) {
    this.logger.log('GET /.well-known/oauth-authorization-server');
    return this.oauth2Service.getServerMetadata(resolveBaseUrl(req));
  }

  @Get('.well-known/openid-configuration')
  getOpenIdConfiguration(@Req() req: Request) {
    this.logger.log('GET /.well-known/openid-configuration');
    return this.oauth2Service.getServerMetadata(resolveBaseUrl(req));
  }

  @Get('.well-known/oauth-protected-resource')
  getOAuthProtectedResourceMetadata(@Req() req: Request) {
    this.logger.log('GET /.well-known/oauth-protected-resource');
    return this.oauth2Service.getResourceMetadata(resolveBaseUrl(req));
  }

  @Get('.well-known/oauth-protected-resource/mcp')
  getOAuthProtectedResourceMcpMetadata(@Req() req: Request) {
    this.logger.log('GET /.well-known/oauth-protected-resource/mcp');
    return this.oauth2Service.getResourceMetadata(resolveBaseUrl(req));
  }

  @Post('oauth/register')
  @HttpCode(HttpStatus.CREATED)
  async registerDynamicClient(@Body() dto: DynamicClientRegistrationDto) {
    this.logger.log(
      `POST /oauth/register - Client registration request received: ${JSON.stringify(dto)}`,
    );
    const registered = await this.oauth2Service.registerClient(dto);
    this.logger.log(
      `Client registered successfully: client_id=${registered.client_id}`,
    );
    return registered;
  }

  @Get('oauth/authorize')
  async authorize(
    @Query('response_type') responseType: string,
    @Query('client_id') clientId: string,
    @Query('redirect_uri') redirectUri: string,
    @Query('scope') scope: string,
    @Query('state') state: string,
    @Query('code_challenge') codeChallenge: string,
    @Query('code_challenge_method') codeChallengeMethod: string,
    @Query('resource') resource: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    this.logger.log(
      `GET /oauth/authorize - client_id=${clientId}, redirect_uri=${redirectUri}, response_type=${responseType}`,
    );
    if (responseType !== 'code') {
      throw new BadRequestException({
        error: 'unsupported_response_type',
        error_description: 'OAuth 2.1 only supports response_type=code',
        message: 'OAuth 2.1 only supports response_type=code',
      });
    }
    if (!clientId || !redirectUri) {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: 'client_id and redirect_uri are required',
        message: 'client_id and redirect_uri are required',
      });
    }
    if (!codeChallenge) {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: 'code_challenge is required in OAuth 2.1',
        message: 'code_challenge is required in OAuth 2.1',
      });
    }

    const client = await this.oauth2Service.getClient(clientId);
    if (!client) {
      this.logger.warn(`Client not found during /oauth/authorize: ${clientId}`);
      const accept = req.headers.accept || '';
      if (accept.includes('application/json') && !accept.includes('text/html')) {
        throw new BadRequestException({
          error: 'invalid_client',
          error_description: `Client not found: ${clientId}`,
          message: `Client not found: ${clientId}`,
        });
      }
      res.status(HttpStatus.BAD_REQUEST);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(this.renderClientNotFoundHtml(clientId));
    }

    if (!this.oauth2Service.isRedirectUriAllowed(client, redirectUri)) {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: `redirect_uri not registered: ${redirectUri}`,
        message: `redirect_uri not registered: ${redirectUri}`,
      });
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(
      this.renderAuthorizeHtml({
        client,
        clientId,
        redirectUri,
        scope: scope || 'mcp:read mcp:write',
        state: state || '',
        codeChallenge,
        codeChallengeMethod: codeChallengeMethod || 'S256',
        resource: resource || '',
      }),
    );
  }

  @Post('oauth/authorize/decision')
  async authorizeDecision(
    @Body() body: Record<string, string>,
    @Res() res: Response,
  ) {
    this.logger.log(
      `POST /oauth/authorize/decision - client_id=${body.client_id}, email=${body.email}`,
    );
    const {
      client_id: clientId,
      redirect_uri: redirectUri,
      scope,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      resource,
      email,
      password,
    } = body;

    const client = await this.oauth2Service.getClient(clientId);
    if (!client) {
      res.status(HttpStatus.BAD_REQUEST);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(this.renderClientNotFoundHtml(clientId || 'desconocido'));
    }

    let user;
    try {
      user = await this.authService.validateUserCredentials(email, password);
    } catch (err) {
      if (err instanceof UnauthorizedException) {
        res.status(HttpStatus.UNAUTHORIZED);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(
          this.renderAuthorizeHtml({
            client,
            clientId,
            redirectUri,
            scope: scope || 'mcp:read mcp:write',
            state: state || '',
            codeChallenge,
            codeChallengeMethod: codeChallengeMethod || 'S256',
            resource: resource || '',
            email,
            errorMessage: 'Correo electrónico o contraseña incorrectos.',
          }),
        );
      }
      throw err;
    }

    const code = await this.oauth2Service.createAuthorizationCode({
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod: (codeChallengeMethod as 'S256' | 'plain') || 'S256',
      userId: user.id,
      userEmail: user.email,
      userRole: user.role,
      scope: scope || 'mcp:read mcp:write',
      resource,
    });

    const targetUrl = new URL(redirectUri);
    targetUrl.searchParams.set('code', code);
    if (state) {
      targetUrl.searchParams.set('state', state);
    }

    return res.redirect(HttpStatus.FOUND, targetUrl.toString());
  }

  @Post('oauth/token')
  @HttpCode(HttpStatus.OK)
  async token(
    @Body() body: Record<string, string>,
    @Req() req: Request,
  ) {
    this.logger.log(
      `POST /oauth/token - client_id=${body.client_id || 'header'}, grant_type=${body.grant_type}`,
    );
    let clientId = body.client_id;
    let clientSecret = body.client_secret;

    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Basic ')) {
      const credentials = Buffer.from(
        authHeader.slice(6).trim(),
        'base64',
      ).toString('utf8');
      const colonIdx = credentials.indexOf(':');
      if (colonIdx !== -1) {
        const rawId = credentials.slice(0, colonIdx);
        const rawSecret = credentials.slice(colonIdx + 1);
        try {
          clientId = decodeURIComponent(rawId);
          clientSecret = decodeURIComponent(rawSecret);
        } catch {
          clientId = rawId;
          clientSecret = rawSecret;
        }
      }
    }

    const {
      grant_type: grantType,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      resource,
    } = body;

    if (grantType !== 'authorization_code') {
      throw new BadRequestException({
        error: 'unsupported_grant_type',
        error_description: `Unsupported grant_type: ${grantType}. OAuth 2.1 requires authorization_code`,
        message: `Unsupported grant_type: ${grantType}. OAuth 2.1 requires authorization_code`,
      });
    }

    if (!code || !redirectUri || !codeVerifier) {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: 'code, redirect_uri, and code_verifier are required',
        message: 'code, redirect_uri, and code_verifier are required',
      });
    }

    if (!clientId) {
      throw new BadRequestException({
        error: 'invalid_client',
        error_description: 'client_id is required',
        message: 'client_id is required',
      });
    }

    return this.oauth2Service.exchangeAuthorizationCode({
      clientId,
      clientSecret,
      code,
      redirectUri,
      codeVerifier,
      resource,
    });
  }

  private renderClientNotFoundHtml(clientId: string): string {
    const safeClientId = escapeHtml(clientId);
    return `
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="UTF-8">
        <title>Cliente OAuth no encontrado - Nexus MCP</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
          .card { background: #1e293b; padding: 2rem; border-radius: 1rem; width: 100%; max-width: 500px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); border: 1px solid #7f1d1d; }
          h2 { margin-top: 0; color: #f87171; font-size: 1.35rem; }
          p, li { color: #cbd5e1; font-size: 0.92rem; line-height: 1.5; }
          code { background: #0f172a; padding: 0.15rem 0.4rem; border-radius: 0.35rem; color: #38bdf8; word-break: break-all; }
          .box { background: #0f172a; padding: 1rem; border-radius: 0.6rem; border: 1px solid #334155; margin-top: 1rem; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>Cliente OAuth no encontrado</h2>
          <p>El identificador <code>${safeClientId}</code> no está registrado en este servidor.</p>
          <div class="box">
            <p style="margin-top:0;"><strong>¿Usas MCP Inspector?</strong></p>
            <p style="margin-bottom:0.5rem;">MCP Inspector v2 guarda el <code>client_id</code> en disco en <code>~/.mcp-inspector/storage/oauth.json</code> (no en cookies ni en el <code>localStorage</code> de <code>localhost:4000</code>). Para regenerarlo:</p>
            <ol style="margin:0; padding-left:1.25rem;">
              <li>En la pestaña del <strong>MCP Inspector</strong> (<code>127.0.0.1:6274</code> / <code>localhost:6274</code>), abre <strong>Authentication</strong> y pulsa <strong>Clear OAuth State</strong>; o elimina la entrada de este servidor en <code>~/.mcp-inspector/storage/oauth.json</code>.</li>
              <li>Vuelve a pulsar <strong>Connect</strong> para que Inspector ejecute un nuevo registro en <code>/oauth/register</code> (quedará guardado en PostgreSQL).</li>
            </ol>
          </div>
        </div>
      </body>
      </html>
    `;
  }

  private renderAuthorizeHtml(params: {
    client: OAuthClient;
    clientId: string;
    redirectUri: string;
    scope: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    resource: string;
    email?: string;
    errorMessage?: string;
  }): string {
    return `
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="UTF-8">
        <title>Autorizar MCP - Nexus Ecommerce</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
          .card { background: #1e293b; padding: 2rem; border-radius: 1rem; width: 100%; max-width: 440px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); border: 1px solid #334155; }
          h2 { margin-top: 0; color: #38bdf8; font-size: 1.5rem; text-align: center; }
          p { color: #94a3b8; font-size: 0.9rem; line-height: 1.4; }
          .badge { display: inline-block; background: #0369a1; color: #e0f2fe; padding: 0.2rem 0.6rem; border-radius: 9999px; font-size: 0.75rem; margin-bottom: 1rem; }
          .scope-box { background: #0f172a; padding: 0.75rem; border-radius: 0.5rem; font-family: monospace; font-size: 0.85rem; color: #38bdf8; margin-bottom: 1.25rem; }
          .error-box { background: #450a0a; border: 1px solid #dc2626; color: #fecaca; padding: 0.75rem; border-radius: 0.5rem; font-size: 0.85rem; margin-bottom: 1rem; }
          .form-group { margin-bottom: 1rem; }
          label { display: block; font-size: 0.85rem; margin-bottom: 0.4rem; color: #cbd5e1; }
          input { width: 100%; box-sizing: border-box; padding: 0.65rem; border-radius: 0.5rem; background: #0f172a; border: 1px solid #475569; color: #f8fafc; font-size: 0.9rem; }
          input:focus { outline: none; border-color: #38bdf8; }
          .btn { width: 100%; padding: 0.75rem; border: none; border-radius: 0.5rem; background: #0284c7; color: white; font-weight: 600; cursor: pointer; font-size: 0.95rem; margin-top: 0.5rem; transition: background 0.2s; }
          .btn:hover { background: #0369a1; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>Nexus MCP OAuth 2.1</h2>
          <div style="text-align: center;"><span class="badge">RFC 8414 / RFC 9728 + PKCE</span></div>
          <p>La aplicación <strong>${escapeHtml(params.client.clientName)}</strong> (<code>${escapeHtml(params.client.clientId)}</code>) solicita acceso al servidor MCP Streamable HTTP.</p>
          
          <div class="scope-box">
            Permisos requeridos:<br/>
            <strong>${escapeHtml(params.scope)}</strong>
          </div>

          ${params.errorMessage ? `<div class="error-box">${escapeHtml(params.errorMessage)}</div>` : ''}

          <form action="/oauth/authorize/decision" method="POST">
            <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
            <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
            <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
            <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
            <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
            <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
            <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />

            <div class="form-group">
              <label>Correo Electrónico:</label>
              <input type="email" name="email" value="${escapeHtml(params.email || 'admin@ecommerce.com')}" required />
            </div>

            <div class="form-group">
              <label>Contraseña:</label>
              <input type="password" name="password" value="${params.email ? '' : 'admin123'}" required />
            </div>

            <button type="submit" class="btn">Autorizar y Vincular MCP</button>
          </form>
        </div>
      </body>
      </html>
    `;
  }
}
