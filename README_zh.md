# IDaaS Alibaba Cloud Authentication Plugin

简体中文 | [English](README.md)

使用阿里云身份完成 IDaaS Core 认证。

## 环境与安装

支持 Node.js 20、22、24，JavaScript CommonJS/ESM 以及 TypeScript 4.7 及以上版本。本 SDK 用于 Node.js，不用于浏览器。请以 npm registry 中的实际可用版本为准；评估尚未发布的版本时，使用提供的安装包归档。

当前候选版本为尚未发布的 `0.1.2-beta.0`，从 npm 安装 Core，并使用提供的归档安装当前候选版本。

```sh
npm install @cloud-idaas/core-sdk@0.1.2-beta.0 ./cloud-idaas-core-alibabacloud-authentication-plugin-0.1.2-beta.0.tgz
```

## 使用

准备包含插件认证、openApiEndpoint 及其他必填字段的 Core JSON 配置，通过 CLOUD_IDAAS_CONFIG_PATH 指定文件，并配置已授权的阿里云身份。 将以下 ESM 示例保存为 `example.mjs`，通过 Node.js 运行。CommonJS 使用相同的具名导出和 `require`，异步调用放在 async 函数中。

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

## 配置

初始化 Core 前注册 `AlibabaOpenApiCredentialProvider`。将 `authnMethod` 设为 `PLUGIN`、`pluginName` 设为 `alibabacloudPluginCredentialProvider`，并提供 `openApiEndpoint` 及其他 Core 必填配置。阿里云身份须具有访问目标 IDaaS 应用的权限。

一次请求的 scope 只能包含一个 audience。使用已支持插件别名的既有配置仍可兼容。注入的凭证来源及请求实现仍由调用方管理。

默认 User-Agent 以 `idaas-typescript-core-alibabacloud-authentication-plugin/<version>` 开头，随后是 Core 标识、Node.js 版本和操作系统信息。公开的 `getSDKVersion()` 返回插件构建版本，保留预发布标签；无版本的源码构建返回 `unknown`。诊断标签由 Core 的 `httpConfiguration` 提供。默认读取可用的本机主机名，可用 `userAgentHostname` 指定别名，或用 `userAgentHostnameEnabled: false` 关闭。

合法的 `httpConfiguration.userAgent` 会替换整个请求头。插件忽略 `ALIBABA_CLOUD_USER_AGENT` 环境变量。诊断标签中请勿填入凭据。

自定义 `tokenOperation(request, endpoint, context)` 接收 `context.userAgent`，须将其转发为 User-Agent。原有双参数回调仍然兼容。请使用此插件依赖中声明的 Core SDK 版本。

## `0.1.2-beta.0` 错误处理与迁移

自定义 `tokenOperation` 抛错时请携带数字类型的 `statusCode` 及 `data.Code`、`data.RequestId`、`headers` 等结构化字段。插件也读取顶层字段。只匹配 `OpenApiAuthenticationFailed` 会漏掉 HTTP 失败。例如，HTTP 400 携带 `Throttling.User` 时可重试，HTTP 500 携带 `UnauthorizedOperation` 时不可重试。

从 `@cloud-idaas/core-sdk` 导入 `classifyError(err)`，可识别凭据提供者或缓存包装的 SDK 异常。判断 HTTP 状态时请使用 `statusCode` 或异常类型（4xx 为 `ClientException`，5xx 为 `ServerException`）。`errorCode` 现在保留格式合法的服务端错误码，包括 SDK 未知的码。只有缺失或格式无效时才回退到 `HTTP_<status>`。排查问题时可提供 `requestId`，即使响应体为空或不是 JSON，也可从 `X-IDaaS-Request-Id` 等响应头提取。

POP 返回 HTTP 200，但响应中只有 `code: 401` 等错误信息且缺少预期业务数据时，SDK 会抛出 `ClientException`，其 `statusCode` 为 `401`。

启动时请为 `IDaaSCredentialProviderFactory.init()` 预留最多四次默认 Scope 的预热时间。仅 `throttling` 和 `transient` 可触发重试。每次重试前 Core 都会记录脱敏的 `factory_warmup_retry` 警告，三次等待依次为 250–500、500–1000、1000–2000 毫秒。有效的 `Retry-After` 更长时按其等待，超过 5 秒则停止重试。最终失败时 Promise 被拒绝，`isInitialized()` 仍为 false。应用可决定再次初始化或退出。

直接调用 `getToken()` 时插件不会自动重试。请勿在 `tokenOperation` 或自定义 `HttpClient` 中叠加重试。普通续期失败后 Core 保留有效令牌。如需在等待刷新失败时收到异常，可将 Core 的 `failureMode` 设为 `STRICT`。

## 传输配置与继承

插件第三个可选 `PluginCallContext` 参数接收 Core 的有效传输快照。自定义 `tokenOperation` 参数次序不变，上下文在 `userAgent` 之外增加可选 `transport`。默认路径保留官方请求/响应模型、凭据链与 ACS3 签名，将签名请求交给 Core，统一代理、TLS 和超时；不修改进程代理环境或官方全局模块。

工厂注入外部 HTTP 客户端时，Core 同时通过 `PluginCallContext.httpClient` 传递借用的执行器。默认路径将签名请求交给它，且不会关闭它。关闭工厂或插件会阻止迟到的凭据源再发起新请求；已开始的外部操作可通过请求的可选 `signal` 协作取消。

共享插件按工厂绑定隔离，最多长期缓存 16 组传输；更多合法并发使用临时资源并在调用结束后释放。工厂只停止和释放自己的绑定。全部工厂结束后由调用方等待 `plugin.close()`；注入凭据和自定义操作仍由调用方管理。取消 SDK 等待不代表已取消不可协作的外部操作。

## 示例与支持

[examples](examples) 提供 CommonJS、ESM 和 TypeScript 示例。问题反馈请使用 [GitHub Issues](https://github.com/cloud-idaas/idaas-typescript-core-alibabacloud-authentication-plugin/issues)，开发说明见源码仓库的[贡献指南](https://github.com/cloud-idaas/idaas-typescript-core-alibabacloud-authentication-plugin/blob/master/CONTRIBUTING.md)。

## 许可证

[Apache License 2.0](LICENSE)。
