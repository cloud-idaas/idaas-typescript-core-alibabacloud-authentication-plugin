import Client from '@alicloud/eiam20211201';
import { OpenApiUtil, type $OpenApiUtil } from '@alicloud/openapi-core';
import { Request, type RuntimeOptions } from '@darabonba/typescript';
import {
  type HttpClient,
  type HttpRequest,
  parseJson,
  CredentialException,
  buildConfiguredUserAgent,
} from '@cloud-idaas/core-sdk';

function material(value: unknown): string {
  if (typeof value !== 'string' || !value)
    throw new CredentialException('Official credential material is missing', 'InvalidCredential');
  return value;
}

/** Uses official generated models, credentials and ACS3 signing with the Core transport. */
export class CoreOpenApiClient extends Client {
  constructor(
    config: $OpenApiUtil.Config,
    private readonly http: HttpClient,
    private readonly userAgent: HttpRequest['userAgent'],
    private readonly signal?: AbortSignal,
  ) {
    super(config);
  }
  async callApi(
    params: $OpenApiUtil.Params,
    input: $OpenApiUtil.OpenApiRequest,
    _runtime: RuntimeOptions,
  ): Promise<{ [key: string]: unknown }> {
    this.assertOpen();
    const request = new Request();
    request.protocol = this._protocol || params.protocol;
    request.method = params.method;
    request.pathname = params.pathname;
    request.query = input.query || {};
    request.headers = {
      host: this._endpoint,
      'x-acs-version': params.version,
      'x-acs-action': params.action,
      'user-agent': buildConfiguredUserAgent(this.userAgent?.configuration, this.userAgent),
      'x-acs-date': OpenApiUtil.getTimestamp(),
      'x-acs-signature-nonce': OpenApiUtil.getNonce(),
      accept: 'application/json',
    };
    const algorithm = 'ACS3-HMAC-SHA256';
    const payload = OpenApiUtil.hash(Buffer.from(''), algorithm).toString('hex');
    request.headers['x-acs-content-sha256'] = payload;
    const credential = await this._credential.getCredential();
    this.assertOpen();
    if (credential.providerName)
      request.headers['x-acs-credentials-provider'] = credential.providerName;
    if (credential.type === 'bearer') {
      request.headers['x-acs-bearer-token'] = material(credential.bearerToken);
      request.query.SignatureType = 'BEARERTOKEN';
    } else if (credential.type === 'id_token')
      request.headers['x-acs-zero-trust-idtoken'] = material(credential.securityToken);
    else {
      if (credential.securityToken) {
        request.headers['x-acs-accesskey-id'] = material(credential.accessKeyId);
        request.headers['x-acs-security-token'] = credential.securityToken;
      }
      request.headers.Authorization = OpenApiUtil.getAuthorization(
        request,
        algorithm,
        payload,
        material(credential.accessKeyId),
        material(credential.accessKeySecret),
      );
    }
    const url = new URL(`${request.protocol}://${this._endpoint}${request.pathname}`);
    url.search = new URLSearchParams(request.query).toString();
    const response = await this.http.send({
      url: url.href,
      method: 'POST',
      headers: request.headers,
      userAgent: this.userAgent,
      signal: this.signal,
    });
    return {
      statusCode: response.statusCode,
      headers: response.headers,
      body: parseJson(response),
    };
  }
  private assertOpen(): void {
    if (this.signal?.aborted)
      throw new CredentialException('Authentication plugin request is closed', 'Closed');
  }
}
