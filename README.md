# IDaaS Alibaba Cloud Authentication Plugin

[Simplified Chinese](README_zh.md) | English

Use an Alibaba Cloud identity to authenticate with IDaaS Core.

## Requirements and installation

Supports Node.js 20, 22, and 24, JavaScript CommonJS/ESM, and TypeScript 4.7 or later. This is a Node.js SDK, not a browser SDK. Check your registry for available beta versions; use a provided package archive when evaluating an unreleased version.

The current unreleased candidate is `0.1.2-beta.0`. Install Core from npm alongside the supplied archive:

```sh
npm install @cloud-idaas/core-sdk@0.1.2-beta.0 ./cloud-idaas-core-alibabacloud-authentication-plugin-0.1.2-beta.0.tgz
```

## Usage

Prepare a Core JSON configuration with plugin authentication, openApiEndpoint, and the other required Core fields. Set CLOUD_IDAAS_CONFIG_PATH to the file, and configure an authorized Alibaba Cloud identity. Save the following ESM example as `example.mjs` and run it with Node.js. CommonJS uses the same named exports through `require`; asynchronous calls belong inside an async function.

```javascript
import { IDaaSCredentialProviderFactory } from '@cloud-idaas/core-sdk';
import { AlibabaOpenApiCredentialProvider } from '@cloud-idaas/core-alibabacloud-authentication-plugin';

IDaaSCredentialProviderFactory.registerPlugin(new AlibabaOpenApiCredentialProvider());
await IDaaSCredentialProviderFactory.init();
try {
  const provider = await IDaaSCredentialProviderFactory.getIDaaSCredentialProvider();
  const token = await provider.getAccessToken();
  // Pass the token to a trusted resource client; never print credentials.
} finally {
  await IDaaSCredentialProviderFactory.close();
}
```

## Configuration

Register `AlibabaOpenApiCredentialProvider` before initializing Core. Set `authnMethod` to `PLUGIN`, `pluginName` to `alibabacloudPluginCredentialProvider`, and provide `openApiEndpoint` along with the required Core configuration. Configure an Alibaba Cloud identity authorized for the intended IDaaS application.

A request scope must identify one audience. Existing configurations using the supported plugin alias remain compatible. Injected credential sources and request implementations remain caller-owned.

The default User-Agent starts with `idaas-typescript-core-alibabacloud-authentication-plugin/<version>`, followed by the Core identifier, Node.js version, and operating system. Public `getSDKVersion()` returns this plugin's build version, including prerelease labels, or `unknown` for an unversioned source build. Core's `httpConfiguration` supplies the diagnostic labels. The hostname is collected locally by default when available. Set `userAgentHostname` for an alias or `userAgentHostnameEnabled: false` to omit it.

A valid `httpConfiguration.userAgent` replaces the entire header. The plugin ignores `ALIBABA_CLOUD_USER_AGENT`. Never include credentials in diagnostic labels.

Custom `tokenOperation(request, endpoint, context)` implementations receive `context.userAgent` and must forward it as their User-Agent. Existing two-argument callbacks remain compatible. Use the Core SDK version declared in this plugin's dependencies.

## Error handling in `0.1.2-beta.0`

For a custom `tokenOperation`, include a numeric `statusCode` and structured fields such as `data.Code`, `data.RequestId` and `headers` on errors. The plugin also reads top-level fields. Matching only `OpenApiAuthenticationFailed` will miss HTTP failures. For example, HTTP 400 with `Throttling.User` is retryable, while HTTP 500 with `UnauthorizedOperation` is not.

Use `classifyError(err)` from `@cloud-idaas/core-sdk` to inspect SDK errors, including errors wrapped by a credential provider or cache. Use `statusCode` or the HTTP exception type for status checks (4xx `ClientException`, 5xx `ServerException`). The `errorCode` field now preserves valid service codes, including unfamiliar ones. `HTTP_<status>` is a fallback for missing or invalid codes. For troubleshooting, `requestId` can come from a response header such as `X-IDaaS-Request-Id` even when the body is empty or non-JSON.

A POP HTTP 200 response with `code: 401` and no expected payload raises `ClientException` with `statusCode: 401`.

Allow time for up to four default-scope warmup attempts during `IDaaSCredentialProviderFactory.init()`. Only `throttling` and `transient` failures qualify for retries. Before each retry Core logs a sanitized `factory_warmup_retry` warning and waits 250–500, 500–1000 or 1000–2000 ms respectively. A longer valid `Retry-After` replaces that wait up to 5 seconds. Above 5 seconds Core stops retrying. On failure the promise rejects and `isInitialized()` stays false. The application can initialize again or exit.

Direct `getToken()` calls have no plugin retries. Avoid stacking retries in `tokenOperation` or a custom `HttpClient`. Core retains valid tokens after ordinary renewal failures. Set Core’s `failureMode` to `STRICT` to surface awaited refresh failures.

## Transport configuration and inheritance

Plugins accept an optional third `PluginCallContext` argument carrying Core's effective transport snapshot. Custom `tokenOperation` still receives its existing arguments; the context adds optional `transport` alongside `userAgent`. The default path retains official request/response models, credentials and ACS3 signing, and sends signed requests through Core for consistent proxy, TLS and timeout behavior. It does not change process proxy variables or patch official modules.

When the factory injects an external HTTP client, Core also supplies the borrowed executor as `PluginCallContext.httpClient`. The default operation sends its signed request through that executor and never closes it. Factory or plugin shutdown prevents late credential sources from starting new requests; already-running external operations can cooperate through the request's optional `signal`.

A shared plugin isolates factory bindings. At most 16 transport groups remain cached; additional simultaneous groups use temporary resources and are released after use. Factories stop/release their own binding. After all factories finish, call and await `plugin.close()`; injected credentials and custom operations remain caller-owned. A canceled SDK wait does not claim to cancel an uncooperative custom source.

## Examples and support

See [examples](examples) for CommonJS, ESM, and TypeScript samples. Report issues through [GitHub Issues](https://github.com/cloud-idaas/idaas-typescript-core-alibabacloud-authentication-plugin/issues). Development instructions are in the repository's [contribution guide](https://github.com/cloud-idaas/idaas-typescript-core-alibabacloud-authentication-plugin/blob/master/CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE).
