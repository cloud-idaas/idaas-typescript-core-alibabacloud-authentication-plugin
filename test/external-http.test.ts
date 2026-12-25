import assert from 'node:assert/strict';
import {
  IDaaSCredentialProviderFactory,
  resolveTransportConfiguration,
  type IDaaSClientConfig,
  type HttpClient,
  type HttpRequest,
} from '@cloud-idaas/core-sdk';
import type Credential from '@alicloud/credentials';
import { AlibabaOpenApiCredentialProvider } from '../src';

const config: IDaaSClientConfig = {
  idaasInstanceId: 'instance',
  clientId: 'client',
  issuer: 'https://issuer.example',
  tokenEndpoint: 'https://issuer.example/token',
  openApiEndpoint: 'https://eiam.example',
  scope: 'resource|read',
  authnConfiguration: { authnMethod: 'PLUGIN', pluginName: 'alibabacloudPluginCredentialProvider' },
  httpConfiguration: { useHttpsProxy: false },
};
const credential = {
  type: 'access_key',
  accessKeyId: 'synthetic-ak',
  accessKeySecret: 'synthetic-secret',
};
const logger = { info() {}, warn() {}, error() {} };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function response() {
  return {
    statusCode: 200,
    headers: {},
    body: JSON.stringify({ TokenResponse: { AccessToken: 'synthetic', ExpiresIn: 3600 } }),
  };
}
function pluginWithSource(source: () => Promise<typeof credential>) {
  return new AlibabaOpenApiCredentialProvider({
    credential: { getCredential: source } as unknown as Credential,
  });
}

describe('borrowed plugin HTTP executors', () => {
  it('signs through the factory HTTP executor without transferring ownership', async () => {
    const requests: HttpRequest[] = [];
    let closes = 0;
    const http = {
      send: async (request: HttpRequest) => {
        requests.push(request);
        return response();
      },
      close: () => closes++,
    };
    const plugin = pluginWithSource(async () => credential);
    const factory = new IDaaSCredentialProviderFactory({
      plugins: [plugin],
      httpClient: http,
      cache: { logger },
    });
    try {
      await factory.init(config);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.method, 'POST');
      assert.match(requests[0]?.headers?.Authorization || '', /^ACS3-HMAC-SHA256 /);
      assert.match(requests[0]?.headers?.['user-agent'] || '', /idaas-typescript-core-sdk\//);
      assert.match(
        requests[0]?.headers?.['user-agent'] || '',
        /idaas-typescript-core-alibabacloud-authentication-plugin\//,
      );
      assert.equal(requests[0]?.signal?.aborted, false);
      await factory.close();
      assert.equal(requests[0]?.signal?.aborted, true);
    } finally {
      await factory.close();
      await plugin.close();
    }
    assert.equal(closes, 0);
  });
  it('isolates two factories sharing a plugin and the same borrowed HTTP client', async () => {
    let sends = 0;
    let closes = 0;
    const http = {
      send: async () => {
        sends++;
        return response();
      },
      close: () => closes++,
    };
    const plugin = pluginWithSource(async () => credential);
    const options = { plugins: [plugin], httpClient: http, cache: { logger } };
    const first = new IDaaSCredentialProviderFactory(options);
    const second = new IDaaSCredentialProviderFactory(options);
    try {
      await Promise.all([first.init(config), second.init(config)]);
      await first.close();
      await second.getIDaaSCredentialProvider('resource|other');
      assert.equal(sends, 3);
      assert.equal(closes, 0);
    } finally {
      await first.close();
      await second.close();
      await plugin.close();
    }
    assert.equal(closes, 0);
  });
  for (const stop of ['factory', 'plugin'] as const) {
    it(`prevents late credential reads from starting borrowed HTTP after ${stop} shutdown`, async () => {
      let entered!: () => void;
      let release!: (value: typeof credential) => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const source = new Promise<typeof credential>((resolve) => {
        release = resolve;
      });
      let sends = 0;
      const http: HttpClient = {
        send: async () => {
          sends++;
          return response();
        },
      };
      const plugin = pluginWithSource(() => {
        entered();
        return source;
      });
      const factory = new IDaaSCredentialProviderFactory({
        plugins: [plugin],
        httpClient: http,
        cache: { logger },
      });
      const initialization = assert.rejects(factory.init(config), { errorCode: 'Closed' });
      try {
        await started;
        await (stop === 'factory' ? factory.close() : plugin.close());
        await initialization;
      } finally {
        release(credential);
        await tick();
        await factory.close();
        await plugin.close();
      }
      assert.equal(sends, 0);
    });
  }
  it('rejects external snapshots without an executor instead of guessing their route', async () => {
    const plugin = pluginWithSource(async () => credential);
    try {
      const transport = resolveTransportConfiguration({
        httpClient: { send: async () => response() },
      });
      await assert.rejects(plugin.getToken(config, config.scope, { transport }), {
        errorCode: 'InvalidConfiguration',
      });
    } finally {
      await plugin.close();
    }
  });
  it('cancels SDK waits for an active uncooperative borrowed request without closing it', async () => {
    let entered!: () => void;
    let release!: (value: ReturnType<typeof response>) => void;
    let signal: AbortSignal | undefined;
    let closes = 0;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<ReturnType<typeof response>>((resolve) => {
      release = resolve;
    });
    const http = {
      send: (request: HttpRequest) => {
        signal = request.signal;
        entered();
        return pending;
      },
      close: () => closes++,
    };
    const plugin = pluginWithSource(async () => credential);
    const factory = new IDaaSCredentialProviderFactory({
      plugins: [plugin],
      httpClient: http,
      cache: { logger },
    });
    const initialization = assert.rejects(factory.init(config), { errorCode: 'Closed' });
    try {
      await started;
      await factory.close();
      await initialization;
      assert.equal(signal?.aborted, true);
    } finally {
      release(response());
      await tick();
      await factory.close();
      await plugin.close();
    }
    assert.equal(closes, 0);
  });
  it('allows more than sixteen simultaneous borrowed transports without closing callers', async () => {
    const plugin = pluginWithSource(async () => credential);
    const replies: (() => void)[] = [];
    let closes = 0;
    const requests = Array.from({ length: 18 }, () => {
      const httpClient = {
        send: () =>
          new Promise<ReturnType<typeof response>>((resolve) => {
            replies.push(() => resolve(response()));
          }),
        close: () => closes++,
      };
      const transport = resolveTransportConfiguration({ httpClient });
      return plugin.getToken(config, config.scope, { transport, httpClient });
    });
    try {
      await tick();
      assert.equal(replies.length, 18);
    } finally {
      for (const reply of replies) reply();
      await Promise.all(requests);
      await plugin.close();
    }
    assert.equal(closes, 0);
  });
  it('does not reuse a different borrowed executor for the same explicit binding', async () => {
    const plugin = pluginWithSource(async () => credential);
    const calls = [0, 0];
    const clients: HttpClient[] = calls.map((_, index) => ({
      send: async () => {
        calls[index]!++;
        return response();
      },
    }));
    const transport = resolveTransportConfiguration({ httpClient: clients[0] });
    try {
      for (const httpClient of clients)
        await plugin.getToken(config, config.scope, { transport, httpClient });
      assert.deepEqual(calls, [1, 1]);
    } finally {
      await plugin.close();
    }
  });
});
