#!/usr/bin/env ts-node
import {
  CodeartifactClient,
  ListPackageVersionsCommand,
  GetAuthorizationTokenCommand,
  GetRepositoryEndpointCommand,
  PackageFormat
} from '@aws-sdk/client-codeartifact';
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { execSync, exec } from 'child_process';
import { writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { promisify } from 'util';

const execAsync = promisify(exec);

interface TestConfig {
  domain: string;
  domainOwner: string;
  repository: string;
  packageScope: string;
  packageName: string;
  publisherRoleArn: string;
  proxyUrl: string;
  region: string;
}

class SwiftPackagePublishTest {
  private config: TestConfig;
  private workDir: string;
  private publisherClient?: CodeartifactClient;

  constructor(config: TestConfig) {
    this.config = config;
    this.workDir = join(process.cwd(), 'test-package-temp');
  }

  private log(message: string) {
    console.log(`[${new Date().toISOString()}] ${message}`);
  }

  private logSuccess(message: string) {
    console.log(`\x1b[32m✓\x1b[0m ${message}`);
  }

  private logError(message: string) {
    console.error(`\x1b[31m✗\x1b[0m ${message}`);
  }

  private async execCommand(
    command: string,
    cwd: string,
    env?: NodeJS.ProcessEnv
  ): Promise<string> {
    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd,
        env: env || process.env,
      });
      if (stderr) {
        this.log(`Command stderr: ${stderr}`);
      }
      return stdout;
    } catch (error: any) {
      throw new Error(`Command "${command}" failed: ${error.message}\n${error.stderr || ''}`);
    }
  }

  private async getExistingVersions(): Promise<string[]> {
    this.log('Fetching existing package versions from CodeArtifact...');

    const client = new CodeartifactClient({ region: this.config.region });

    try {
      const command = new ListPackageVersionsCommand({
        domain: this.config.domain,
        domainOwner: this.config.domainOwner,
        repository: this.config.repository,
        format: PackageFormat.SWIFT,
        namespace: this.config.packageScope,
        package: this.config.packageName,
      });

      const response = await client.send(command);
      const versions = response.versions?.map(v => v.version!).filter(v => v) || [];

      this.log(`Found ${versions.length} existing version(s): ${versions.join(', ') || 'none'}`);
      return versions;
    } catch (error: any) {
      if (error.name === 'ResourceNotFoundException') {
        this.log('Package does not exist yet. Starting from version 1.0.0');
        return [];
      }
      throw error;
    }
  }

  private calculateNextVersion(existingVersions: string[]): string {
    if (existingVersions.length === 0) {
      return '1.0.0';
    }

    // Parse semantic versions and find the highest
    const semverRegex = /^(\d+)\.(\d+)\.(\d+)$/;
    let maxMajor = 0;
    let maxMinor = 0;
    let maxPatch = 0;

    for (const version of existingVersions) {
      const match = version.match(semverRegex);
      if (match) {
        const [, major, minor, patch] = match.map(Number);
        if (major > maxMajor ||
           (major === maxMajor && minor > maxMinor) ||
           (major === maxMajor && minor === maxMinor && patch > maxPatch)) {
          maxMajor = major;
          maxMinor = minor;
          maxPatch = patch;
        }
      }
    }

    // Increment patch version
    const nextVersion = `${maxMajor}.${maxMinor}.${maxPatch + 1}`;
    this.log(`Next version will be: ${nextVersion}`);
    return nextVersion;
  }

  private createSwiftPackage(version: string) {
    this.log(`Creating Swift package in ${this.workDir}...`);

    // Clean up existing directory
    if (existsSync(this.workDir)) {
      rmSync(this.workDir, { recursive: true, force: true });
    }
    mkdirSync(this.workDir, { recursive: true });

    // Create Package.swift
    const packageSwift = `// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "${this.config.packageName}",
    products: [
        .library(
            name: "${this.config.packageName}",
            targets: ["${this.config.packageName}"]),
    ],
    targets: [
        .target(
            name: "${this.config.packageName}",
            dependencies: []),
        .testTarget(
            name: "${this.config.packageName}Tests",
            dependencies: ["${this.config.packageName}"]),
    ]
)
`;
    writeFileSync(join(this.workDir, 'Package.swift'), packageSwift);

    // Create source directory and file
    const sourcesDir = join(this.workDir, 'Sources', this.config.packageName);
    mkdirSync(sourcesDir, { recursive: true });

    const sourceCode = `/// A test package published via integration test
public struct ${this.config.packageName} {
    /// Package version
    public static let version = "${version}"

    /// Current timestamp of package creation
    public static let buildTimestamp = "${new Date().toISOString()}"

    /// Greet with package info
    public static func greet() -> String {
        return "Hello from ${this.config.packageName} v\\(version)!"
    }

    public init() {}
}
`;
    writeFileSync(join(sourcesDir, `${this.config.packageName}.swift`), sourceCode);

    // Create test directory
    const testsDir = join(this.workDir, 'Tests', `${this.config.packageName}Tests`);
    mkdirSync(testsDir, { recursive: true });

    const testCode = `import XCTest
@testable import ${this.config.packageName}

final class ${this.config.packageName}Tests: XCTestCase {
    func testVersion() throws {
        XCTAssertEqual(${this.config.packageName}.version, "${version}")
    }

    func testGreeting() throws {
        let greeting = ${this.config.packageName}.greet()
        XCTAssertTrue(greeting.contains("${version}"))
    }
}
`;
    writeFileSync(join(testsDir, `${this.config.packageName}Tests.swift`), testCode);

    this.logSuccess(`Swift package created with version ${version}`);
  }

  private async assumePublisherRole(): Promise<void> {
    this.log('Assuming publisher role...');

    const stsClient = new STSClient({ region: this.config.region });
    const command = new AssumeRoleCommand({
      RoleArn: this.config.publisherRoleArn,
      RoleSessionName: `integration-test-${Date.now()}`,
      DurationSeconds: 3600,
    });

    const response = await stsClient.send(command);
    const credentials = response.Credentials!;

    // Create CodeArtifact client with assumed role credentials
    this.publisherClient = new CodeartifactClient({
      region: this.config.region,
      credentials: {
        accessKeyId: credentials.AccessKeyId!,
        secretAccessKey: credentials.SecretAccessKey!,
        sessionToken: credentials.SessionToken!,
      },
    });

    // Set environment variables for Swift CLI
    process.env.AWS_ACCESS_KEY_ID = credentials.AccessKeyId!;
    process.env.AWS_SECRET_ACCESS_KEY = credentials.SecretAccessKey!;
    process.env.AWS_SESSION_TOKEN = credentials.SessionToken!;

    this.logSuccess('Publisher role assumed successfully');
  }

  private async loginToCodeArtifact(): Promise<void> {
    this.log('Generating CodeArtifact authorization token...');

    const command = new GetAuthorizationTokenCommand({
      domain: this.config.domain,
      domainOwner: this.config.domainOwner,
      durationSeconds: 43200, // 12 hours
    });

    const response = await this.publisherClient!.send(command);
    const token = response.authorizationToken!;

    this.log('Getting repository endpoint...');
    const endpointCommand = new GetRepositoryEndpointCommand({
      domain: this.config.domain,
      domainOwner: this.config.domainOwner,
      repository: this.config.repository,
      format: PackageFormat.SWIFT,
    });

    const endpointResponse = await this.publisherClient!.send(endpointCommand);
    const endpoint = endpointResponse.repositoryEndpoint!;

    this.log(`Logging in to Swift Package Registry at ${endpoint}...`);

    // Login to CodeArtifact
    const loginCommand = `swift package-registry login "${endpoint}login" --token "${token}"`;
    execSync(loginCommand, {
      cwd: this.workDir,
      stdio: 'inherit'
    });

    this.logSuccess('Logged in to CodeArtifact successfully');
  }

  private async verifyPackageViaProxy(version: string): Promise<void> {
    this.log('Verifying package is accessible via proxy using Swift PM...');

    const testDir = join(tmpdir(), `verify-proxy-${Date.now()}`);
    const registryConfigDir = join(testDir, '.swiftpm-registry');

    try {
      // Create test directories
      mkdirSync(testDir, { recursive: true });
      mkdirSync(registryConfigDir, { recursive: true });

      // Create Package.swift that depends on the published package
      const packageSwift = `// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ProxyVerifier",
    platforms: [.macOS(.v13)],
    dependencies: [
        .package(id: "${this.config.packageScope}.${this.config.packageName}",
                 exact: "${version}")
    ],
    targets: [
        .target(
            name: "ProxyVerifier",
            dependencies: [
                .product(name: "${this.config.packageName}",
                        package: "${this.config.packageScope}.${this.config.packageName}")
            ]
        )
    ]
)
`;

      writeFileSync(join(testDir, 'Package.swift'), packageSwift);
      this.log(`Created test Package.swift depending on ${this.config.packageScope}.${this.config.packageName}@${version}`);

      // Create isolated registry configuration environment
      const env = {
        ...process.env,
        SWIFTPM_REGISTRY_PATH: registryConfigDir,
      };

      // Logout from any existing registry (in isolated config)
      this.log('Configuring isolated Swift registry environment...');
      try {
        await this.execCommand('swift package-registry logout', testDir, env);
      } catch (error) {
        // Logout might fail if not logged in, which is fine
        this.log('No previous registry login to logout from (expected)');
      }

      // Set proxy as the registry (no authentication required for read-only access)
      this.log(`Setting proxy as registry: ${this.config.proxyUrl}`);
      await this.execCommand(
        `swift package-registry set "${this.config.proxyUrl}"`,
        testDir,
        env
      );

      // Resolve package via proxy
      this.log('Resolving package dependencies via proxy...');
      const resolveOutput = await this.execCommand('swift package resolve', testDir, env);
      this.log(`Resolve output: ${resolveOutput.trim()}`);

      // Verify Package.resolved was created and contains our package
      const resolvedPath = join(testDir, 'Package.resolved');
      if (!existsSync(resolvedPath)) {
        throw new Error('Package.resolved was not created');
      }

      const resolvedContent = readFileSync(resolvedPath, 'utf-8');
      const resolvedData = JSON.parse(resolvedContent);

      // Check if our package is in the resolved dependencies
      const packageIdentity = `${this.config.packageScope}.${this.config.packageName}`;
      const foundPin = resolvedData.pins?.find((pin: any) =>
        pin.identity === packageIdentity &&
        pin.state?.version === version
      );

      if (!foundPin) {
        this.log(`Package.resolved content: ${resolvedContent}`);
        throw new Error(
          `Package ${packageIdentity}@${version} not found in Package.resolved`
        );
      }

      // Verify .build directory contains the package
      const buildPath = join(testDir, '.build', 'repositories');
      if (!existsSync(buildPath)) {
        throw new Error('Package was not downloaded to .build directory');
      }

      this.logSuccess(`Package ${packageIdentity}@${version} successfully resolved via proxy`);
      this.log(`Package registry: ${this.config.proxyUrl}`);
      this.log(`Resolved package location: ${foundPin.location || 'N/A'}`);
    } finally {
      // Cleanup test directory
      if (existsSync(testDir)) {
        rmSync(testDir, { recursive: true, force: true });
        this.log('Cleaned up verification test directory');
      }
    }
  }

  private cleanup() {
    this.log('Cleaning up temporary files...');
    if (existsSync(this.workDir)) {
      rmSync(this.workDir, { recursive: true, force: true });
    }
  }

  async run(): Promise<void> {
    console.log('\n========================================');
    console.log('Swift Package Publish Integration Test');
    console.log('========================================\n');

    try {
      // Step 1: Get existing versions
      const existingVersions = await this.getExistingVersions();

      // Step 2: Calculate next version
      const nextVersion = this.calculateNextVersion(existingVersions);

      // Step 3: Create Swift package
      this.createSwiftPackage(nextVersion);

      // Step 4: Assume publisher role
      await this.assumePublisherRole();

      // Step 5: Login to CodeArtifact
      await this.loginToCodeArtifact();

      // Step 6: Publish package (directly to CodeArtifact, not through proxy)
      // Note: Publishing must go directly to CodeArtifact
      const publishCommand = `swift package-registry publish ${this.config.packageScope}.${this.config.packageName} ${nextVersion} --url https://${this.config.domain}-${this.config.domainOwner}.d.codeartifact.${this.config.region}.amazonaws.com/swift/${this.config.repository}`;

      this.log(`Publishing to CodeArtifact directly...`);
      const output = execSync(publishCommand, {
        cwd: this.workDir,
        encoding: 'utf-8',
        stdio: 'pipe'
      });

      this.logSuccess('Package published successfully!');
      this.log(output.trim());

      // Step 7: Wait a moment for propagation
      this.log('Waiting for package to propagate...');
      await new Promise(resolve => setTimeout(resolve, 3000));

      // Step 8: Verify via proxy
      await this.verifyPackageViaProxy(nextVersion);

      console.log('\n========================================');
      console.log('✓ Integration test completed successfully!');
      console.log('========================================\n');

      // Cleanup
      this.cleanup();

    } catch (error: any) {
      this.logError(`Integration test failed: ${error.message}`);
      console.error(error);

      // Cleanup on error
      this.cleanup();

      process.exit(1);
    }
  }
}

// Main execution
async function main() {
  // Load configuration from environment or use defaults
  const config: TestConfig = {
    domain: process.env.CODEARTIFACT_DOMAIN || 'swiftpm-domain',
    domainOwner: process.env.CODEARTIFACT_DOMAIN_OWNER || '770024701881',
    repository: process.env.CODEARTIFACT_REPOSITORY || 'swift-packages',
    packageScope: process.env.PACKAGE_SCOPE || 'com-example',
    packageName: process.env.PACKAGE_NAME || 'test-integration',
    publisherRoleArn: process.env.PUBLISHER_ROLE_ARN || 'arn:aws:iam::770024701881:role/SwiftPmProxyStack-PublisherRoleFDE2F285-2Weds1vcQkQV',
    proxyUrl: process.env.PROXY_URL || 'https://5nmbkb4m0h.execute-api.us-east-1.amazonaws.com/v1',
    region: process.env.AWS_REGION || 'us-east-1',
  };

  const test = new SwiftPackagePublishTest(config);
  await test.run();
}

// Run if executed directly
if (require.main === module) {
  main().catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

export { SwiftPackagePublishTest, TestConfig };
