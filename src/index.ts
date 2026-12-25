import Credential from '@alicloud/credentials';
import { GenerateOauthTokenRequest } from '@alicloud/eiam20211201';
import { CoreOpenApiClient } from './core-openapi-client';
import { $OpenApiUtil } from '@alicloud/openapi-core';
import { RetryOptions, RuntimeOptions } from '@darabonba/typescript';
import { SDK_VERSION } from './sdk-version';
import {
  ClientException,
  ConfigException,
  buildConfiguredUserAgent,
  CredentialException,
  DefaultHttpClient,
  type HttpClient,
  normalizeError,
  resolveTransportConfiguration,
  type ResolvedTransportConfiguration,
  type PluginCallContext,
  type IDaaSClientConfig,
  type IDaaSCredential,
  isIDaaSException,
  type PluginCredentialProvider,
  checkResponse,
  classifyError,
  HttpException,
  endpointUrl,
  normalizeScope,
  parseTokenResponse,
  record,
  validateConfig,
} from '@cloud-idaas/core-sdk';

// Official OpenAPI clients expose protocol fields directly or under data.
// Project only scalar metadata and let Core apply the same validation as HTTP.
function field(value: unknown, key: string): unknown {
  try {
    return value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
  } catch {
    return undefined;
  }
}
function checkOpenApiFailure(error: unknown, statusCode: number): void {
  const data = field(error, 'data') ?? field(error, 'body');
  const payload: Record<string, unknown> = {};
  for (const key of [
    'error',
    'error_code',
    'Code',
    'code',
    'request_id',
    'RequestId',
    'requestId',
  ]) {
    const value = field(data, key) ?? field(error, key);
    if (typeof value === 'string' || typeof value === 'number') payload[key] = value;
  }
  const headers: Record<string, string | string[]> = {};
  const source = field(error, 'headers');
  if (source && typeof source === 'object') {
    for (const key of Object.keys(source)) {
      if (!/^(x-(idaas-|acs-|ca-)?request-id|retry-after)$/i.test(key)) continue;
      const value = field(source, key);
      if (
        typeof value === 'string' ||
        (Array.isArray(value) && value.every((item) => typeof item === 'string'))
      )
        headers[key] = value;
    }
  }
  checkResponse({ statusCode, headers, body: JSON.stringify(payload) });
}
/** Returns this plugin's installed build version, including prerelease labels. */
export function getSDKVersion(): string {
  return SDK_VERSION;
}

/** Custom transports must send this value as their User-Agent, preserving their transport SDK marker if any. */
export interface TokenOperationContext {
  userAgent: string;
  transport?: ResolvedTransportConfiguration;
}

/** Official GenerateOauthToken input for one audience, without long-lived access keys. */
export interface GenerateTokenInput {
  /** IDaaS instance ID. */
  instanceId: string;
  /** Machine identity application ID, corresponding to Core clientId. */
  applicationId: string;
  /** Resource server identifier on the left side of scope. */
  audience: string;
  /** Deduplicated permissions for the same resource server. */
  scopeValues: string[];
}
/** Plugin identity and request extension points; construction neither reads identity nor sends requests. */
export interface AlibabaAuthenticationPluginOptions {
  /** Optional official credential instance; otherwise authentication requests use the official default credential chain. */
  credential?: Credential;
  /**
   * Replaces the official OpenAPI call and returns the official body.tokenResponse structure.
   * Custom implementations own their timeout, TLS, and retry policies; errors become sanitized SDK exceptions.
   */
  tokenOperation?: (
    request: GenerateTokenInput,
    endpoint: string,
    context: TokenOperationContext,
  ) => Promise<unknown>;
}

/** Not registered automatically; callers explicitly register the instance with the Core factory. */
export class AlibabaOpenApiCredentialProvider implements PluginCredentialProvider {
  private readonly resources: PluginResource[] = [];
  private readonly stopped = new WeakSet<ResolvedTransportConfiguration>();
  private readonly bindingSignals = new WeakMap<ResolvedTransportConfiguration, AbortController>();
  private readonly snapshots = new WeakMap<
    ResolvedTransportConfiguration,
    ResolvedTransportConfiguration
  >();
  private readonly controllers = new Set<AbortController>();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly lifecycle = new AbortController();
  private closed = false;
  private closing?: Promise<void>;
  private credential?: Credential;
  /**
   * Creates an unregistered plugin; injected credential and request sources remain caller-owned.
   * @param options - Optional official credential or custom request implementation.
   */
  constructor(private readonly options: AlibabaAuthenticationPluginOptions = {}) {
    this.options = { ...options };
  }
  /** Returns the stable canonical plugin name shared with Java/Python/Go. */
  getName(): string {
    return 'alibabacloudPluginCredentialProvider';
  }
  /** Supports the initial TypeScript draft name, sharing the same plugin instance and credential cache as the canonical name. */
  getAliases(): readonly string[] {
    return ['alibabacloudAuthenticationPlugin'];
  }
  /**
   * Converts a single-audience scope to an official request and returns credentials with Unix-second expiration.
   * Creates no token cache; the Core provider handles caching, warmup, refresh, and cleanup.
   * @param config - Core configuration containing the plugin name and OpenAPI endpoint.
   * @param scope - resourceServerIdentifier|permission, with multiple permissions separated by spaces.
   * @returns Validated credentials after the official or injected request completes.
   * @throws IDaaSException - Configuration, client, server, or credential errors, without raw requests or sensitive responses.
   */
  async getToken(
    config: Readonly<IDaaSClientConfig>,
    scope: string,
    context?: PluginCallContext,
  ): Promise<IDaaSCredential> {
    if (this.closed || (context && this.stopped.has(context.transport)))
      throw new CredentialException('Authentication plugin is closed', 'Closed');
    config = validateConfig(config);
    const transport = context
      ? this.snapshot(context.transport)
      : resolveTransportConfiguration({ httpConfiguration: config.httpConfiguration });
    const parts = normalizeScope(scope)
      .split(' ')
      .map((value) => value.split('|'));
    const audiences = new Set(parts.map((value) => value[0]!));
    if (audiences.size !== 1)
      throw new ClientException(
        'The OpenAPI plugin supports only one audience per request',
        'MultipleAudienceNotSupported',
      );
    const request: GenerateTokenInput = {
      instanceId: config.idaasInstanceId,
      applicationId: config.clientId,
      audience: parts[0]![0]!,
      scopeValues: [...new Set(parts.map((value) => value[1]!))],
    };
    const endpoint = endpointUrl(config.openApiEndpoint!);
    const http = transport.httpConfiguration;
    const userAgent = buildConfiguredUserAgent(http, {
      includeRuntime: true,
      primaryComponent: `idaas-typescript-core-alibabacloud-authentication-plugin/${getSDKVersion()}`,
    });
    const started = Date.now();
    let resource: PluginResource | undefined;
    try {
      let response: unknown;
      if (this.options.tokenOperation)
        response = await this.wait(
          this.options.tokenOperation(request, endpoint.href, { userAgent, transport }),
          context ? this.bindingSignal(context.transport).signal : this.lifecycle.signal,
        );
      else {
        // The current official transport reads Config.retryOptions; also explicitly disable legacy runtime retries.
        const retryOptions = new RetryOptions({ retryable: false });
        resource = this.acquire(transport, context?.transport, context?.httpClient);
        const client = new CoreOpenApiClient(
          new $OpenApiUtil.Config({
            endpoint: endpoint.host,
            protocol: endpoint.protocol.slice(0, -1),
            credential: this.options.credential || (this.credential ??= new Credential()),
            connectTimeout: http.connectTimeout,
            readTimeout: http.readTimeout,
            retryOptions,
            globalParameters: new $OpenApiUtil.GlobalParameters({
              headers: { 'user-agent': userAgent },
            }),
          }),
          resource.http,
          {
            configuration: http,
            includeRuntime: true,
            primaryComponent: `idaas-typescript-core-alibabacloud-authentication-plugin/${getSDKVersion()}`,
          },
          resource.stopped.signal,
        );
        response = await this.wait(
          client.generateOauthTokenWithOptions(
            new GenerateOauthTokenRequest(request),
            new RuntimeOptions({
              connectTimeout: http.connectTimeout,
              readTimeout: http.readTimeout,
              ignoreSSL: http.unsafeIgnoreSslCert,
              autoretry: false,
              maxAttempts: 1,
            }),
          ),
          resource.stopped.signal,
        );
      }
      const body = record(record(response).body);
      if (!body.tokenResponse) checkOpenApiFailure(response, 200);
      const data = record(body.tokenResponse);
      return parseTokenResponse(
        {
          access_token: data.accessToken,
          expires_in: data.expiresIn,
          expires_at: data.expiresAt,
          token_type: data.tokenType === undefined ? 'Bearer' : data.tokenType,
        },
        started,
      );
    } catch (error) {
      if (isIDaaSException(error))
        throw normalizeError(
          error,
          { category: 'credential', errorCode: 'OpenApiAuthenticationFailed' },
          { operation: 'plugin' },
        );
      const status = field(error, 'statusCode');
      if (
        typeof status === 'number' &&
        Number.isInteger(status) &&
        status >= 400 &&
        status <= 599
      ) {
        try {
          checkOpenApiFailure(error, status);
        } catch (protocolError) {
          throw normalizeError(
            protocolError,
            { category: 'credential', errorCode: 'OpenApiAuthenticationFailed' },
            { operation: 'plugin' },
          );
        }
      }
      const kind = classifyError(error).kind;
      if (kind === 'transient' || kind === 'configuration')
        throw new HttpException(
          'OpenAPI transport failed',
          kind === 'configuration' ? 'TlsHandshakeFailed' : 'NetworkError',
          { context: { operation: 'plugin' } },
        );
      throw normalizeError(
        error,
        { category: 'credential', errorCode: 'OpenApiAuthenticationFailed' },
        { operation: 'plugin' },
      );
    } finally {
      if (
        resource &&
        --resource.active === 0 &&
        (resource.temporary || resource.stopped.signal.aborted)
      )
        this.dispose(resource);
    }
  }
  private snapshot(binding: ResolvedTransportConfiguration): ResolvedTransportConfiguration {
    if (!binding || typeof binding !== 'object')
      throw new ConfigException('Plugin transport snapshot is required', 'InvalidConfiguration');
    let snapshot = this.snapshots.get(binding);
    if (!snapshot) {
      snapshot = resolveTransportConfiguration({ transportConfiguration: binding });
      this.snapshots.set(binding, snapshot);
    }
    return snapshot;
  }
  private acquire(
    transport: ResolvedTransportConfiguration,
    binding?: ResolvedTransportConfiguration,
    httpClient?: HttpClient,
  ): PluginResource {
    if (
      transport.proxy.mode === 'external' &&
      (!httpClient || typeof httpClient.send !== 'function')
    )
      throw new ConfigException(
        'External transport requires an HTTP client',
        'InvalidConfiguration',
      );
    const key = JSON.stringify(transport);
    let resource = this.resources.find(
      (value) =>
        !value.temporary &&
        value.binding === binding &&
        value.key === key &&
        (transport.proxy.mode !== 'external' || value.http === httpClient) &&
        !value.stopped.signal.aborted,
    );
    if (resource) {
      resource.active++;
      return resource;
    }
    const cached = this.resources.filter((value) => !value.temporary);
    if (cached.length >= 16) {
      const idle = cached.find((value) => value.active === 0);
      if (idle) this.dispose(idle);
    }
    const ownedHttp =
      transport.proxy.mode === 'external'
        ? undefined
        : DefaultHttpClient.fromTransportConfiguration(transport);
    resource = {
      key,
      binding,
      http: ownedHttp ?? httpClient!,
      ownedHttp,
      stopped: new AbortController(),
      active: 1,
      temporary: this.resources.filter((value) => !value.temporary).length >= 16,
    };
    this.resources.push(resource);
    return resource;
  }
  private dispose(resource: PluginResource): void {
    resource.stopped.abort();
    resource.ownedHttp?.close();
    const index = this.resources.indexOf(resource);
    if (index >= 0) this.resources.splice(index, 1);
  }
  private wait<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    const task = new Promise<T>((resolve, reject) => {
      const abort = () =>
        reject(new CredentialException('Authentication plugin request is closed', 'Closed'));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      void operation
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abort));
    });
    this.tasks.add(task);
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    );
    return task;
  }
  stopTransport(transport: ResolvedTransportConfiguration): void {
    this.stopped.add(transport);
    this.bindingSignal(transport).abort();
    for (const resource of this.resources)
      if (resource.binding === transport) {
        resource.stopped.abort();
        resource.ownedHttp?.close();
      }
  }
  private bindingSignal(transport: ResolvedTransportConfiguration): AbortController {
    let controller = this.bindingSignals.get(transport);
    if (!controller) {
      controller = new AbortController();
      this.bindingSignals.set(transport, controller);
      this.controllers.add(controller);
    }
    return controller;
  }
  releaseTransport(transport: ResolvedTransportConfiguration): Promise<void> {
    this.stopTransport(transport);
    const controller = this.bindingSignals.get(transport);
    if (controller) this.controllers.delete(controller);
    for (const resource of [...this.resources])
      if (resource.binding === transport) this.dispose(resource);
    return Promise.resolve();
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.lifecycle.abort();
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    for (const resource of this.resources) {
      resource.stopped.abort();
      resource.ownedHttp?.close();
    }
    this.closing = Promise.allSettled(this.tasks).then(() => {
      for (const resource of [...this.resources]) this.dispose(resource);
    });
    return this.closing;
  }
}
interface PluginResource {
  readonly key: string;
  readonly binding?: ResolvedTransportConfiguration;
  readonly http: HttpClient;
  readonly ownedHttp?: DefaultHttpClient;
  readonly stopped: AbortController;
  readonly temporary: boolean;
  active: number;
}
