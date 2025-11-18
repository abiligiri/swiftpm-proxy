# SwiftPM Proxy for AWS CodeArtifact

A serverless proxy for the Swift Package Registry backed by AWS CodeArtifact. This proxy handles authentication transparently, so developers don't need to provide CodeArtifact tokens manually.

**Read-Only Proxy**: This proxy is designed for read operations only (GET requests). Write operations (publishing packages) must be performed directly against CodeArtifact using the publisher role.

## Architecture

This solution consists of:

- **AWS CodeArtifact**: Domain and repository for hosting Swift packages
- **API Gateway**: REST API endpoint that proxies Swift Package Manager read requests (GET only)
  - Enforces read-only access at the gateway level
  - Returns 405 Method Not Allowed for POST, PUT, PATCH, DELETE requests
- **Proxy Lambda**: Handles incoming GET requests and forwards them to CodeArtifact with authentication
- **Token Refresher Lambda**: Automatically refreshes the CodeArtifact token every 10 hours (tokens expire after 12 hours)
- **Publisher IAM Role**: Separate role for publishing packages (not used by proxy)
- **AWS Secrets Manager**: Stores the CodeArtifact authentication token
- **EventBridge Schedule**: Triggers the token refresher Lambda every 10 hours

## Prerequisites

- Node.js 20.x or later
- AWS CLI configured with appropriate credentials
- AWS CDK CLI: `npm install -g aws-cdk`
- TypeScript: `npm install -g typescript`

## Installation

1. Install dependencies:

```bash
npm install
```

2. Bootstrap CDK (if you haven't already for this AWS account/region):

```bash
cdk bootstrap
```

## Configuration

You can customize the deployment by modifying `bin/app.ts` or passing context variables:

```typescript
new SwiftPmProxyStack(app, 'SwiftPmProxyStack', {
  codeArtifactDomain: 'my-domain',           // Default: 'swiftpm-domain'
  codeArtifactRepository: 'my-repo',         // Default: 'swift-packages'
  tokenRefreshIntervalMinutes: 600,          // Default: 600 (10 hours)
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'us-east-1',
  },
});
```

## Deployment

1. Build the project:

```bash
npm run build
```

2. Review the changes that will be deployed:

```bash
npm run diff
```

3. Deploy the stack:

```bash
npm run deploy
```

After deployment, you'll see outputs including:
- `ApiEndpoint`: The proxy URL to use in your Swift package configuration
- `CodeArtifactDomainName`: The name of the created CodeArtifact domain
- `CodeArtifactRepositoryName`: The name of the created repository
- `SecretArn`: The ARN of the secret storing the CodeArtifact token
- `PublisherRoleArn`: The ARN of the IAM role for publishing packages

## Usage

### Using the Proxy with Swift Package Manager

Once deployed, configure your Swift package to use the proxy endpoint:

1. Get the API endpoint from the CDK output (it will look like: `https://xxxxxxxxxx.execute-api.us-east-1.amazonaws.com/v1/`)

2. In your `Package.swift`, add the registry configuration:

```swift
// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MyPackage",
    dependencies: [
        .package(id: "my-scope.my-package", from: "1.0.0")
    ],
    targets: [
        .target(
            name: "MyPackage",
            dependencies: [
                .product(name: "MyProduct", package: "my-scope.my-package")
            ]
        ),
    ]
)
```

3. Configure the Swift Package Manager registry:

Create or edit `~/.swiftpm/configuration/registries.json`:

```json
{
  "registries": {
    "[default]": {
      "url": "https://xxxxxxxxxx.execute-api.us-east-1.amazonaws.com/v1"
    }
  },
  "version": 1
}
```

Or use the `swift package-registry` command:

```bash
swift package-registry set https://xxxxxxxxxx.execute-api.us-east-1.amazonaws.com/v1
```

### Publishing Packages to CodeArtifact

**Important**: Publishing must bypass the proxy and go directly to CodeArtifact. The proxy only supports GET requests for read operations.

To publish packages, you must assume the **Publisher IAM Role** and authenticate directly with CodeArtifact:

1. Assume the publisher role (get the ARN from deployment outputs):

```bash
export PUBLISHER_ROLE_ARN="<PublisherRoleArn from stack outputs>"

# Assume the role
CREDENTIALS=$(aws sts assume-role \
    --role-arn "$PUBLISHER_ROLE_ARN" \
    --role-session-name publisher-session \
    --query 'Credentials' \
    --output json)

export AWS_ACCESS_KEY_ID=$(echo $CREDENTIALS | jq -r '.AccessKeyId')
export AWS_SECRET_ACCESS_KEY=$(echo $CREDENTIALS | jq -r '.SecretAccessKey')
export AWS_SESSION_TOKEN=$(echo $CREDENTIALS | jq -r '.SessionToken')
```

2. Get a CodeArtifact token using the assumed role:

```bash
export CODEARTIFACT_AUTH_TOKEN=$(aws codeartifact get-authorization-token \
    --domain swiftpm-domain \
    --domain-owner YOUR_AWS_ACCOUNT_ID \
    --query authorizationToken \
    --output text)
```

3. Get the repository endpoint:

```bash
export CODEARTIFACT_ENDPOINT=$(aws codeartifact get-repository-endpoint \
    --domain swiftpm-domain \
    --repository swift-packages \
    --format swift \
    --query repositoryEndpoint \
    --output text)
```

4. Login to Swift Package Registry:

```bash
swift package-registry login "${CODEARTIFACT_ENDPOINT}login" \
    --token "$CODEARTIFACT_AUTH_TOKEN"
```

5. Publish your package directly to CodeArtifact:

```bash
swift package-registry publish <scope>.<package-name> <version> \
    --url "$CODEARTIFACT_ENDPOINT"
```

**Note**: The integration tests in `tests/integration/` demonstrate this complete workflow automatically.

## How It Works

### Token Refresh Process

1. On deployment, a custom resource triggers the token refresher Lambda immediately
2. The token refresher Lambda:
   - Calls CodeArtifact's `GetAuthorizationToken` API
   - Stores the token in Secrets Manager
   - Sets the expiration time (12 hours from now)
3. EventBridge triggers the token refresher every 10 hours to ensure the token is always valid

### Request Proxy Flow (Read Operations)

1. Client (Swift Package Manager) makes a GET request to the API Gateway endpoint
2. API Gateway validates the HTTP method:
   - **GET requests**: Forwarded to the proxy Lambda
   - **POST/PUT/PATCH/DELETE/OPTIONS**: Rejected with 405 Method Not Allowed
3. Proxy Lambda (for GET requests only):
   - Retrieves the CodeArtifact token from Secrets Manager (cached for 5 minutes)
   - Gets the CodeArtifact repository endpoint (cached)
   - Adds the authentication token to the request headers
   - Forwards the request to CodeArtifact
   - Returns the CodeArtifact response to the client

### Method Restrictions

The proxy enforces read-only access at the API Gateway level:

- **Allowed**: `GET` - Proxied to CodeArtifact with authentication
- **Blocked**: `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` - Return 405 with `Allow: GET` header

This ensures write operations cannot be performed through the proxy, maintaining a clear security boundary between read and write access.

## Security Considerations

### Two-Role Architecture

This solution uses separate IAM roles for read and write operations:

1. **Token Refresher Role** (used by proxy):
   - Write to Secrets Manager (the CodeArtifact token)
   - Call `GetAuthorizationToken` on CodeArtifact
   - Read from CodeArtifact repositories (token is tied to this role)
   - **No publish permissions**

2. **Publisher Role** (for publishing only):
   - Publish packages to CodeArtifact (`PublishPackageVersion`, `PutPackageMetadata`)
   - Read from CodeArtifact repositories
   - Get CodeArtifact authorization tokens
   - **Must be assumed explicitly via STS**

### Access Controls

- **API Gateway**: Enforces GET-only requests at the gateway level
  - Non-GET requests return 405 Method Not Allowed before reaching Lambda
  - Reduces attack surface and Lambda invocations
- **Proxy Lambda**: Additional validation rejects non-GET requests
  - Defense-in-depth security
- **Token Security**:
  - Tokens cached in Lambda memory for up to 5 minutes only
  - Secrets Manager encryption at rest
  - All Lambda functions have CloudWatch Logs enabled for monitoring

## Monitoring

All Lambda functions log to CloudWatch Logs:

- `/aws/lambda/SwiftPmProxyStack-TokenRefresher*`: Token refresh logs
- `/aws/lambda/SwiftPmProxyStack-ProxyFunction*`: Request proxy logs

Monitor these logs to ensure the system is working correctly.

## Cost Optimization

- Lambda functions use the Node.js 20 runtime
- AWS SDK v3 clients are excluded from the bundle (provided by Lambda runtime)
- Token and endpoint caching reduces API calls to Secrets Manager and CodeArtifact
- CloudWatch Logs retention is set to 7 days for Lambda functions

## Testing

### Integration Tests

The project includes comprehensive integration tests that validate the entire publish and retrieval workflow.

**Location**: `tests/integration/`

**What it tests**:
- Automatic version calculation and increment
- Swift package creation and structure
- Publisher role assumption and authentication
- Package publishing to CodeArtifact
- Package retrieval through the proxy

**Running the tests**:

```bash
cd tests/integration
npm install
npm test
```

**Expected output**:
- ✅ Fetches existing versions
- ✅ Calculates next version (e.g., 1.0.0 → 1.0.1)
- ✅ Creates Swift package
- ✅ Assumes publisher role
- ✅ Publishes to CodeArtifact
- ✅ Verifies via proxy

See `tests/integration/README.md` for detailed documentation.

## Troubleshooting

### Token refresh fails

Check CloudWatch Logs for the TokenRefresher Lambda. Common issues:
- IAM permissions are incorrect
- CodeArtifact domain or repository doesn't exist
- Secrets Manager is not accessible

### Proxy requests fail

Check CloudWatch Logs for the ProxyFunction Lambda. Common issues:
- Token in Secrets Manager is expired or invalid
- CodeArtifact repository endpoint is incorrect
- Network connectivity issues

### Swift Package Manager can't connect

- Verify the API Gateway endpoint URL is correct
- Check that the API Gateway is deployed and accessible
- Ensure Swift Package Manager is configured to use the correct registry URL

### Getting 405 Method Not Allowed errors

This is expected behavior for write operations:
- The proxy only supports GET requests (read operations)
- Publishing packages must be done directly to CodeArtifact, not through the proxy
- See the "Publishing Packages to CodeArtifact" section for the correct publishing workflow
- Verify you're using the Publisher Role for write operations

## Cleanup

To remove all resources:

```bash
cdk destroy
```

This will delete:
- API Gateway
- Lambda functions
- EventBridge rule
- Secrets Manager secret
- CodeArtifact repository and domain
- All associated IAM roles and policies

## Development

### Project Structure

```
.
├── bin/
│   └── app.ts                      # CDK app entry point
├── lib/
│   └── swiftpm-proxy-stack.ts      # Main CDK stack definition
├── lambda/
│   ├── proxy/
│   │   ├── index.ts                # Proxy Lambda handler
│   │   ├── package.json            # Proxy Lambda dependencies
│   │   └── tsconfig.json           # Proxy Lambda TypeScript config
│   └── token-refresher/
│       ├── index.ts                # Token refresher Lambda handler
│       ├── package.json            # Token refresher dependencies
│       └── tsconfig.json           # Token refresher TypeScript config
├── tests/
│   └── integration/
│       ├── publish-test.ts         # Integration test
│       ├── package.json            # Test dependencies
│       ├── README.md               # Test documentation
│       └── run-test.sh             # Test runner script
├── cdk.json                        # CDK configuration
├── package.json                    # Root package.json
├── tsconfig.json                   # Root TypeScript configuration
└── README.md                       # This file
```

### Building

```bash
npm run build
```

### Synthesizing CloudFormation

```bash
npm run synth
```

### Running CDK Diff

```bash
npm run diff
```

## License

This project is licensed under the MIT License.

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.
