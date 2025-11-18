# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a **read-only serverless proxy** for the Swift Package Registry backed by AWS CodeArtifact. The proxy handles authentication transparently so developers don't need CodeArtifact tokens for read operations. Write operations (publishing) must bypass the proxy and go directly to CodeArtifact using a separate Publisher IAM role.

## Build and Deployment Commands

```bash
# Build TypeScript
npm run build

# Deploy to AWS
npm run deploy

# Or deploy without approval prompts
npx cdk deploy --require-approval never

# View changes before deployment
npm run diff

# Synthesize CloudFormation template
npm run synth
```

## Testing

### Integration Tests
Located in `tests/integration/` - validates end-to-end publish and retrieval workflow.

```bash
cd tests/integration
npm install
npm test
```

The integration test:
- Fetches existing package versions from CodeArtifact
- Calculates next semantic version (auto-increments patch)
- Creates a Swift package with source and tests
- Assumes the Publisher IAM role via STS
- Publishes directly to CodeArtifact (bypassing proxy)
- Verifies package is accessible through the proxy

## Architecture

### Two-Role Security Model

**Critical Design Decision**: This project uses **separate IAM roles** for read and write operations:

1. **Token Refresher Role** (used by proxy Lambda):
   - Generates CodeArtifact tokens for read access
   - Token is tied to this role, so it needs read permissions
   - **NO publish permissions**
   - Used by: Token Refresher Lambda, Proxy Lambda (via token)

2. **Publisher Role** (for publishing only):
   - Has publish permissions (`PublishPackageVersion`, `PutPackageMetadata`)
   - Must be assumed explicitly via STS
   - **NOT used by the proxy**
   - Used by: Integration tests, CI/CD pipelines, developers

**Why this matters**: CodeArtifact tokens are tied to the IAM role that generates them. The proxy uses tokens from the Token Refresher role, which only has read permissions. This ensures the proxy cannot be used to publish packages even if compromised.

### API Gateway GET-Only Enforcement

The proxy enforces read-only access at **two levels**:

1. **API Gateway Level** (primary enforcement):
   - Only GET method configured on proxy resource (`/{proxy+}`)
   - POST, PUT, PATCH, DELETE, OPTIONS use `MockIntegration` that returns 405
   - Returns proper `Allow: GET` header
   - Blocks write operations before reaching Lambda

2. **Lambda Level** (defense-in-depth):
   - Additional validation in `lambda/proxy/index.ts`
   - Returns 405 if non-GET requests somehow reach Lambda

### Lambda Functions

- **lambda/proxy/index.ts**: Handles GET requests, proxies to CodeArtifact with authentication
  - Caches CodeArtifact token (5 min) and endpoint (indefinitely)
  - Only handles GET method

- **lambda/token-refresher/index.ts**: Refreshes CodeArtifact token every 10 hours
  - Runs on EventBridge schedule
  - Stores token in Secrets Manager
  - Token is valid for 12 hours, refreshed every 10 hours for safety

### CDK Stack Structure

The main stack (`lib/swiftpm-proxy-stack.ts`) creates:
- CodeArtifact domain and repository
- Secrets Manager secret for token
- Two Lambda functions with NodejsFunction (esbuild bundling)
- API Gateway with mock integration for 405 responses
- Publisher IAM role (separate from Lambda execution roles)
- EventBridge schedule for token refresh
- Custom resource to trigger initial token generation

## Key Implementation Details

### Publishing Workflow

**Publishing MUST bypass the proxy**. The correct workflow:

1. Assume Publisher role via STS
2. Generate CodeArtifact token using assumed credentials
3. Login to Swift Package Registry: `swift package-registry login ${ENDPOINT}login --token ${TOKEN}`
4. Publish directly to CodeArtifact: `swift package-registry publish --url ${ENDPOINT}`

See `tests/integration/publish-test.ts` for complete implementation.

### Lambda Bundling

Both Lambdas use `NodejsFunction` with:
- `externalModules: ['@aws-sdk/*']` - AWS SDK v3 provided by Lambda runtime
- `minify: true` - Smaller bundle size
- `sourceMap: true` - Better debugging

### Stack Customization

Customize deployment via `bin/app.ts` or stack props:
- `codeArtifactDomain` (default: 'swiftpm-domain')
- `codeArtifactRepository` (default: 'swift-packages')
- `tokenRefreshIntervalMinutes` (default: 600)

## Common Gotchas

1. **Don't add publish permissions to TokenRefresher role** - Publishing requires separate Publisher role
2. **API Gateway changes require new deployment** - `cdk deploy` automatically handles this
3. **Token is tied to the role that generates it** - Can't use TokenRefresher's token for publishing
4. **Login must go directly to CodeArtifact** - Swift Package Registry login bypasses the proxy
5. **Integration tests need Swift 5.9+** - Required for Swift Package Registry commands

## CDK Build Process

1. TypeScript compilation: `npm run build` compiles to `dist/`
2. CDK reads: `cdk.json` specifies `"app": "node dist/bin/app.js"`
3. Lambda bundling: `NodejsFunction` uses esbuild at synth time
4. Deployment: CloudFormation changeset applied via `cdk deploy`

## Stack Outputs

After deployment, note these outputs:
- `ApiEndpoint` - Proxy URL for Swift Package Manager configuration
- `PublisherRoleArn` - Role ARN for publishing (must assume via STS)
- `CodeArtifactDomainName` - Domain name
- `CodeArtifactRepositoryName` - Repository name
- `SecretArn` - Secrets Manager secret storing token
