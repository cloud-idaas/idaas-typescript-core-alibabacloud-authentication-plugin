import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { type Socket } from 'node:net';
import Credential, { Config } from '@alicloud/credentials';
import {
  type IDaaSClientConfig,
  resolveTransportConfiguration,
  HttpException,
} from '@cloud-idaas/core-sdk';
import { AlibabaOpenApiCredentialProvider } from '../src';

const configuration: IDaaSClientConfig = {
  idaasInstanceId: 'instance',
  clientId: 'app',
  issuer: 'https://issuer.example',
  tokenEndpoint: 'https://issuer.example/token',
  openApiEndpoint: 'https://eiam.example',
  scope: 'resource|read',
  authnConfiguration: { authnMethod: 'PLUGIN', pluginName: 'alibabacloudPluginCredentialProvider' },
  httpConfiguration: { useHttpsProxy: false },
};
const response = { body: { tokenResponse: { accessToken: 'token', expiresIn: 3600 } } };

describe('plugin binding lifecycle and resource pressure', () => {
  it('keeps independently frozen proxy routes isolated across repeated plugin calls', async () => {
    const hits: number[] = [];
    const servers = [407, 502].map((status) => {
      const server = createServer();
      server.on('connect', (_request, socket) => {
        hits.push(status);
        socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      });
      return server;
    });
    const previous = process.env.HTTPS_PROXY;
    const enabled = process.env.IDAAS_USE_HTTPS_PROXY;
    try {
      const [a, b] = await Promise.all(
        servers.map(async (server) => {
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
          const address = server.address();
          assert.ok(address && typeof address === 'object');
          return `http://127.0.0.1:${address.port}`;
        }),
      );
      assert.ok(a && b);
      process.env.IDAAS_USE_HTTPS_PROXY = 'true';
      process.env.HTTPS_PROXY = a;
      const transport = resolveTransportConfiguration();
      process.env.HTTPS_PROXY = b;
      const plugin = new AlibabaOpenApiCredentialProvider({
        credential: new Credential(
          new Config({ type: 'access_key', accessKeyId: 'test-id', accessKeySecret: 'fixture' }),
        ),
      });
      try {
        for (const selected of [transport, resolveTransportConfiguration(), transport]) {
          const expected = selected === transport ? 407 : 502;
          await assert.rejects(
            plugin.getToken(configuration, 'resource|read', { transport: selected }),
            (error: unknown) => {
              assert.ok(error instanceof HttpException);
              assert.equal(error.context?.proxyStatus, expected);
              return true;
            },
          );
        }
      } finally {
        await plugin.close();
      }
      assert.deepEqual(hits, [407, 502, 407]);
    } finally {
      if (previous === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previous;
      if (enabled === undefined) delete process.env.IDAAS_USE_HTTPS_PROXY;
      else process.env.IDAAS_USE_HTTPS_PROXY = enabled;
      await Promise.all(
        servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
    }
  });
  it('validates custom-operation snapshots once and keeps immutable binding state', async () => {
    const observed: unknown[] = [];
    const plugin = new AlibabaOpenApiCredentialProvider({
      tokenOperation: (_request, _endpoint, context) => {
        observed.push(context.transport);
        return Promise.resolve(response);
      },
    });
    const input = { httpConfiguration: { readTimeout: 2300 }, proxy: { mode: 'direct' as const } };
    try {
      await assert.rejects(
        plugin.getToken(configuration, 'resource|read', {
          transport: { httpConfiguration: { useHttpsProxy: false }, proxy: { mode: 'direct' } },
        }),
        { errorCode: 'InvalidConfiguration' },
      );
      await plugin.getToken(configuration, 'resource|read', { transport: input });
      input.httpConfiguration.readTimeout = 4000;
      await plugin.getToken(configuration, 'resource|read', { transport: input });
      assert.equal(observed[0], observed[1]);
      assert.equal((observed[0] as typeof input).httpConfiguration.readTimeout, 2300);
      assert.ok(Object.isFrozen(observed[0]));
    } finally {
      await plugin.close();
    }
  });
  it('uses official bearer, identity-token and session credential signing paths', async () => {
    let type = '';
    let requests = 0;
    const server = createServer((request, reply) => {
      requests++;
      if (type === 'bearer') assert.equal(request.headers['x-acs-bearer-token'], 'source-bearer');
      else if (type === 'id_token')
        assert.equal(request.headers['x-acs-zero-trust-idtoken'], 'source-id-token');
      else {
        assert.match(String(request.headers.authorization), /^ACS3-HMAC-SHA256 /);
        assert.equal(request.headers['x-acs-security-token'], 'source-session');
      }
      reply.end(JSON.stringify({ TokenResponse: { AccessToken: 'token', ExpiresIn: 3600 } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const plugin = new AlibabaOpenApiCredentialProvider({
      credential: {
        getCredential: () =>
          Promise.resolve({
            type,
            bearerToken: 'source-bearer',
            securityToken: type === 'id_token' ? 'source-id-token' : 'source-session',
            accessKeyId: 'test-ak',
            accessKeySecret: 'test-secret',
            providerName: 'test-provider',
          }),
      } as unknown as Credential,
    });
    try {
      for (type of ['bearer', 'id_token', 'sts'])
        assert.equal(
          (
            await plugin.getToken(
              { ...configuration, openApiEndpoint: `http://127.0.0.1:${address.port}` },
              'resource|read',
            )
          ).accessToken,
          'token',
        );
      assert.equal(requests, 3);
    } finally {
      await plugin.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('cancels only the selected factory wait and observes late custom source failures', async () => {
    const callbacks = new Map<
      string,
      { resolve(value: unknown): void; reject(error: Error): void }
    >();
    const plugin = new AlibabaOpenApiCredentialProvider({
      tokenOperation: (request) =>
        new Promise((resolve, reject) => callbacks.set(request.applicationId, { resolve, reject })),
    });
    const a = resolveTransportConfiguration({ httpConfiguration: { useHttpsProxy: false } });
    const b = resolveTransportConfiguration({ httpConfiguration: { useHttpsProxy: false } });
    const first = assert.rejects(
      plugin.getToken({ ...configuration, clientId: 'a' }, 'resource|read', { transport: a }),
      { errorCode: 'Closed' },
    );
    const second = plugin.getToken({ ...configuration, clientId: 'b' }, 'resource|read', {
      transport: b,
    });
    plugin.stopTransport(a);
    await first;
    callbacks.get('a')!.reject(new Error('private-late-source-failure'));
    callbacks.get('b')!.resolve(response);
    assert.equal((await second).accessToken, 'token');
    await plugin.releaseTransport(a);
    await assert.rejects(plugin.getToken(configuration, 'resource|read', { transport: a }), {
      errorCode: 'Closed',
    });
    const closing = plugin.close();
    assert.equal(plugin.close(), closing);
    await closing;
    await assert.rejects(plugin.getToken(configuration, 'resource|read'), { errorCode: 'Closed' });
  });
  it('serves 17 simultaneous bindings and releases the temporary connection after use', async function () {
    this.timeout(10000);
    const responses: ServerResponse[] = [];
    const sockets = new Set<Socket>();
    let ready!: () => void;
    const allReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let temporaryClosed: Promise<void> = Promise.resolve();
    const server = createServer((request, reply) => {
      assert.match(String(request.headers.authorization), /^ACS3-HMAC-SHA256 Credential=test-ak,/);
      assert.equal(request.headers['x-acs-action'], 'GenerateOauthToken');
      assert.equal(
        new URL(request.url!, 'http://localhost').searchParams.get('ScopeValues.1'),
        'read',
      );
      responses.push(reply);
      if (responses.length === 17) {
        temporaryClosed = new Promise((resolve) => request.socket.once('close', () => resolve()));
        ready();
      }
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const plugin = new AlibabaOpenApiCredentialProvider({
      credential: new Credential(
        new Config({ type: 'access_key', accessKeyId: 'test-ak', accessKeySecret: 'test-secret' }),
      ),
    });
    try {
      const calls = Array.from({ length: 17 }, (_, index) =>
        plugin.getToken(
          {
            ...configuration,
            clientId: `app-${index}`,
            openApiEndpoint: `http://127.0.0.1:${address.port}`,
          },
          'resource|read',
          {
            transport: resolveTransportConfiguration({
              httpConfiguration: { useHttpsProxy: false },
            }),
          },
        ),
      );
      const completed = Promise.all(calls);
      await allReady;
      for (const reply of responses) {
        reply.setHeader('content-type', 'application/json');
        reply.end(JSON.stringify({ TokenResponse: { AccessToken: 'token', ExpiresIn: 3600 } }));
      }
      assert.equal((await completed).length, 17);
      await temporaryClosed;
      assert.equal(sockets.size, 16);
      const next = plugin.getToken(
        { ...configuration, openApiEndpoint: `http://127.0.0.1:${address.port}` },
        'resource|read',
        {
          transport: resolveTransportConfiguration({ httpConfiguration: { useHttpsProxy: false } }),
        },
      );
      const wait = new Promise<void>((resolve) =>
        server.once('request', (_request, reply) => {
          reply.end(JSON.stringify({ TokenResponse: { AccessToken: 'next', ExpiresIn: 3600 } }));
          resolve();
        }),
      );
      await wait;
      assert.equal((await next).accessToken, 'next');
    } finally {
      await plugin.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
