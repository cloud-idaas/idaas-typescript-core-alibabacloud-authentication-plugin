const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createServer } = require('node:http');
const CredentialModule = require('@alicloud/credentials');
const { AlibabaOpenApiCredentialProvider, getSDKVersion } = require('../src');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const Credential = CredentialModule.default || CredentialModule;
const corePackage = JSON.parse(
  fs.readFileSync(
    path.join(path.dirname(require.resolve('@cloud-idaas/core-sdk')), '../package.json'),
  ),
);

async function requestUserAgent(httpConfiguration, custom = false) {
  let received;
  const server = createServer((request, response) => {
    received = request.headers['user-agent'];
    response.setHeader('connection', 'close');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ TokenResponse: { AccessToken: 'test-token', ExpiresIn: 3600 } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const plugin = new AlibabaOpenApiCredentialProvider({
    credential: new Credential(
      new CredentialModule.Config({
        type: 'access_key',
        accessKeyId: 'test-ak',
        accessKeySecret: 'test-secret',
      }),
    ),
    ...(custom
      ? {
          tokenOperation: async (_request, endpoint, context) => {
            const response = await fetch(endpoint, {
              headers: { 'user-agent': context.userAgent },
            });
            assert.equal(response.status, 200);
            return { body: { tokenResponse: { accessToken: 'test-token', expiresIn: 3600 } } };
          },
        }
      : {}),
    ...(custom === null ? { tokenOperation: null } : {}),
  });
  try {
    await plugin.getToken(
      {
        idaasInstanceId: 'example',
        clientId: 'example',
        issuer: 'https://issuer.example',
        tokenEndpoint: 'https://issuer.example/token',
        openApiEndpoint: 'http://127.0.0.1:' + server.address().port,
        scope: 'resource|read',
        authnConfiguration: {
          authnMethod: 'PLUGIN',
          pluginName: 'alibabacloudPluginCredentialProvider',
        },
        httpConfiguration,
      },
      'resource|read',
    );
    return received;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('Official OpenAPI User-Agent propagation', () => {
  it('sends the unified plugin-first User-Agent without official prefixes when custom operation is omitted or null', async () => {
    const previous = os.hostname;
    os.hostname = () => 'local-node';
    try {
      const expectedPrefix = `idaas-typescript-core-alibabacloud-authentication-plugin/${getSDKVersion()} idaas-typescript-core-sdk/${corePackage.version} Node.js/${process.versions.node} OS(${process.platform}; ${process.arch})`;
      for (const custom of [undefined, null]) {
        const value = await requestUserAgent(undefined, custom);
        assert(value.startsWith(expectedPrefix), value);
        assert(!value.includes('AlibabaCloud'), value);
        assert(!value.includes('TeaDSL'), value);
        assert(value.includes(' hostname/local-node'), value);
      }
      assert.equal(getSDKVersion(), require('../package.json').version);
    } finally {
      os.hostname = previous;
    }
  });
  it('preserves diagnostic labels through official and custom request implementations', async () => {
    const configuration = {
      userAgentApplicationName: 'app/name',
      userAgentApplicationVersion: '1.2.3-beta',
      userAgentDeploymentEnvironment: 'custom environment',
      userAgentHostname: 'node-alias',
    };
    const expectedPrefix = `idaas-typescript-core-alibabacloud-authentication-plugin/${getSDKVersion()} idaas-typescript-core-sdk/${corePackage.version} Node.js/${process.versions.node} OS(${process.platform}; ${process.arch})`;
    for (const custom of [false, true]) {
      const value = await requestUserAgent(configuration, custom);
      assert(value.startsWith(expectedPrefix), value);
      assert(!value.includes('AlibabaCloud'), value);
      assert(!value.includes('TeaDSL'), value);
      const expectedTokens = [
        'hostname/node-alias',
        'app/app-name',
        'app-version/1.2.3-beta',
        'deployment/custom-environment',
      ];
      let cursor = expectedPrefix.length;
      for (const token of expectedTokens) {
        const index = value.indexOf(' ' + token, cursor);
        assert(index >= cursor, `Expected ${token} in order within ${value}`);
        cursor = index + token.length + 1;
      }
      const disabled = await requestUserAgent(
        { ...configuration, userAgentHostnameEnabled: false },
        custom,
      );
      assert(!disabled.includes('hostname/'));
      assert(disabled.includes('app/app-name'));
      const override = await requestUserAgent({ ...configuration, userAgent: 'Legacy/9' }, custom);
      assert.equal(override, 'Legacy/9');
    }
  });
  it('enforces the 512-byte budget when adding the plugin component', async () => {
    for (const custom of [false, true]) {
      const value = await requestUserAgent(
        {
          userAgentHostnameEnabled: false,
          userAgentApplicationName: 'a'.repeat(128),
          userAgentApplicationVersion: 'b'.repeat(128),
          userAgentDeploymentEnvironment: 'c'.repeat(128),
        },
        custom,
      );
      assert(Buffer.byteLength(value, 'utf8') <= 512, value);
      assert(value.includes('app/' + 'a'.repeat(128)), value);
      assert(value.includes('app-version/' + 'b'.repeat(128)), value);
      assert(!value.includes('deployment/'), value);
      assert(
        value.startsWith(
          `idaas-typescript-core-alibabacloud-authentication-plugin/${getSDKVersion()} idaas-typescript-core-sdk/${corePackage.version} Node.js/`,
        ),
        value,
      );
    }
  });
  it('builds its own public version from package metadata and falls back for source-only builds', function () {
    this.timeout(30000);
    const root = path.resolve(__dirname, '..');
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'idaas-plugin-version-'));
    try {
      for (const name of ['src', 'scripts', 'tsconfig.json', 'package.json', '.prettierrc.json'])
        fs.cpSync(path.join(root, name), path.join(fixture, name), { recursive: true });
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'dir');
      const pkg = require('../package.json');
      fs.writeFileSync(
        path.join(fixture, 'package.json'),
        JSON.stringify({ ...pkg, version: '7.6.5-beta.4' }),
      );
      execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
        cwd: fixture,
        stdio: 'pipe',
      });
      const built = require(path.join(fixture, 'dist/index.js'));
      assert.equal(built.getSDKVersion(), '7.6.5-beta.4');
      fs.unlinkSync(path.join(fixture, 'package.json'));
      execFileSync(process.execPath, [path.join(fixture, 'scripts/build-version.cjs')], {
        cwd: fixture,
        stdio: 'pipe',
      });
      assert(
        fs.readFileSync(path.join(fixture, 'src/sdk-version.ts'), 'utf8').includes("'unknown'"),
      );
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });
  it('replaces the default User-Agent cleanly when httpConfiguration.userAgent is configured', async () => {
    const value = await requestUserAgent({ userAgent: 'ExampleApp/3.0' });
    assert.equal(value, 'ExampleApp/3.0');
  });
  it('ignores ALIBABA_CLOUD_USER_AGENT environment variable', async () => {
    const previous = process.env.ALIBABA_CLOUD_USER_AGENT;
    process.env.ALIBABA_CLOUD_USER_AGENT = 'LegacyApp/4.0';
    try {
      const inherited = await requestUserAgent();
      assert(
        inherited.startsWith(
          `idaas-typescript-core-alibabacloud-authentication-plugin/${getSDKVersion()} idaas-typescript-core-sdk/${corePackage.version} Node.js/`,
        ),
        inherited,
      );
      assert(!inherited.includes('LegacyApp/4.0'), inherited);
      assert(!inherited.includes('AlibabaCloud'), inherited);
      assert(!inherited.includes('TeaDSL'), inherited);
      const explicit = await requestUserAgent({ userAgent: 'ConfiguredApp/5.0' });
      assert.equal(explicit, 'ConfiguredApp/5.0');
    } finally {
      if (previous === undefined) delete process.env.ALIBABA_CLOUD_USER_AGENT;
      else process.env.ALIBABA_CLOUD_USER_AGENT = previous;
    }
  });
});
