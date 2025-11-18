# SwiftPM Proxy Integration Tests

This directory contains integration tests for the SwiftPM Proxy that verify end-to-end package publishing and retrieval functionality.

## Test: Package Publishing

The `publish-test.ts` integration test performs the following operations:

1. **Fetches Existing Versions**: Queries CodeArtifact to get all existing versions of the test package
2. **Calculates Next Version**: Determines the next semantic version to publish (increments patch version)
3. **Creates Swift Package**: Generates a complete Swift package with:
   - `Package.swift` manifest
   - Source code with version and timestamp
   - Unit tests
4. **Assumes Publisher Role**: Uses STS to assume the IAM role with publish permissions
5. **Authenticates with CodeArtifact**: Generates auth token and logs in via Swift Package Registry
6. **Publishes Package**: Publishes the new version directly to CodeArtifact
7. **Verifies via Proxy**: Confirms the package is accessible through the proxy endpoint

## Prerequisites

- Node.js 20.x or later
- Swift 5.9 or later
- AWS credentials configured
- Publisher role exists in the stack

## Installation

```bash
cd tests/integration
npm install
```

## Running the Tests

### Default Configuration

Uses the default configuration from the deployed stack:

```bash
npm test
```

### Custom Configuration

Override defaults using environment variables:

```bash
export CODEARTIFACT_DOMAIN=my-domain
export CODEARTIFACT_DOMAIN_OWNER=123456789012
export CODEARTIFACT_REPOSITORY=my-repo
export PACKAGE_SCOPE=com-mycompany
export PACKAGE_NAME=my-test-package
export PUBLISHER_ROLE_ARN=arn:aws:iam::123456789012:role/MyPublisherRole
export PROXY_URL=https://xxx.execute-api.us-east-1.amazonaws.com/v1
export AWS_REGION=us-east-1

npm test
```

### Run Directly with ts-node

```bash
ts-node publish-test.ts
```

## Test Output

The test provides detailed logging of each step:

```
========================================
Swift Package Publish Integration Test
========================================

[2025-11-18T...] Fetching existing package versions from CodeArtifact...
[2025-11-18T...] Found 2 existing version(s): 1.0.0, 1.0.1
[2025-11-18T...] Next version will be: 1.0.2
[2025-11-18T...] Creating Swift package in .../test-package-temp...
✓ Swift package created with version 1.0.2
[2025-11-18T...] Assuming publisher role...
✓ Publisher role assumed successfully
[2025-11-18T...] Generating CodeArtifact authorization token...
[2025-11-18T...] Logging in to Swift Package Registry at https://...
✓ Logged in to CodeArtifact successfully
[2025-11-18T...] Publishing to CodeArtifact directly...
✓ Package published successfully!
[2025-11-18T...] Waiting for package to propagate...
[2025-11-18T...] Verifying package is accessible via proxy...
✓ Package version 1.0.2 is accessible via proxy

========================================
✓ Integration test completed successfully!
========================================
```

## Configuration Options

| Variable | Description | Default |
|----------|-------------|---------|
| `CODEARTIFACT_DOMAIN` | CodeArtifact domain name | `swiftpm-domain` |
| `CODEARTIFACT_DOMAIN_OWNER` | AWS account ID | `770024701881` |
| `CODEARTIFACT_REPOSITORY` | Repository name | `swift-packages` |
| `PACKAGE_SCOPE` | Swift package scope | `com-example` |
| `PACKAGE_NAME` | Package name to test | `test-integration` |
| `PUBLISHER_ROLE_ARN` | IAM role for publishing | From stack output |
| `PROXY_URL` | Proxy API endpoint | From stack output |
| `AWS_REGION` | AWS region | `us-east-1` |

## What Gets Published

Each test run publishes a new version of the test package with:

- **Package Name**: `{PACKAGE_SCOPE}.{PACKAGE_NAME}`
- **Version**: Auto-incremented from latest version
- **Content**:
  - Version string
  - Build timestamp
  - Simple greeting function
  - Unit tests

## Cleanup

The test automatically cleans up temporary files after completion. Packages remain in CodeArtifact for verification.

## Troubleshooting

### Permission Errors

Ensure you have permissions to assume the publisher role:

```bash
aws sts assume-role --role-arn $PUBLISHER_ROLE_ARN --role-session-name test
```

### Swift Package Manager Errors

Check Swift version:

```bash
swift --version  # Should be 5.9+
```

### CodeArtifact Connection Issues

Verify CodeArtifact endpoint is accessible:

```bash
aws codeartifact describe-repository \
  --domain swiftpm-domain \
  --repository swift-packages
```

## CI/CD Integration

This test can be integrated into CI/CD pipelines:

```yaml
# Example GitHub Actions
- name: Run Integration Tests
  env:
    AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
    AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
  run: |
    cd tests/integration
    npm install
    npm test
```

## Test Verification

The test verifies:

- ✅ Version calculation logic works correctly
- ✅ Swift package structure is valid
- ✅ Publisher role can be assumed
- ✅ CodeArtifact authentication succeeds
- ✅ Package publishes successfully
- ✅ Proxy can retrieve the published package
- ✅ Proxy returns correct version information
