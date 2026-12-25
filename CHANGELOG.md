# Changelog

## 0.1.2-beta.0 (Unreleased)

- Use Core `0.1.2-beta.0` to preserve validated OpenAPI error codes, request IDs and retry hints. Migrate `OpenApiAuthenticationFailed` and `HTTP_<status>` comparisons to `statusCode` or Core’s `classifyError(err)`. An embedded POP 401 without a token payload now raises `ClientException` (401).
- Allow up to three Core warmup retries for throttling or transient errors. Direct `getToken()` calls have no plugin retry loop.
- Standardize User-Agent with the initiating SDK first, independent package versions, runtime and OS details, and a 512-byte header budget.
- Sanitize diagnostic labels and fall back safely for invalid overrides; keep shared Core token requests isolated from downstream components.
- Send the IDaaS User-Agent without the official Alibaba Cloud client prefix.

- Refresh locked dependencies and apply the Core dependency-audit policy in CI and release checks.

- Support factory-injected HTTP executors for the default signed operation without closing caller-owned clients; block late credential sources from sending after shutdown.

- Bridge official models, credentials and signing to Core transport; isolate factory bindings and bound reusable transport resources without limiting valid concurrent calls.
- Require Core `0.1.2-beta.0` for the new context and transport contracts.

## 0.1.1-beta.0 (Unreleased)

- Use Core SDK 0.1.1-beta.0.

## 0.1.0-beta.3

- Use the plugin repository name and build version in User-Agent extensions while retaining the official Alibaba Cloud base.
- Expose the plugin build version and propagate Core User-Agent diagnostics through SDK and custom authentication requests. Official requests include a single runtime identifier.
- Use Core SDK 0.1.0-beta.3 for the User-Agent metadata contract.

## 0.1.0-beta.2

- Publish a maintenance prerelease with no API changes.

## 0.1.0-beta.1

- Support IDaaS authentication using an authorized Alibaba Cloud identity.
- Retain compatibility with existing plugin names and honor HTTP configuration.
- Include SDK identification in authentication requests and improve invalid-response handling.
- Provide CommonJS/ESM packages, TypeScript declarations, and English/Chinese usage documentation.
