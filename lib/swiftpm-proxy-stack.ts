import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as codeartifact from 'aws-cdk-lib/aws-codeartifact';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';

export interface SwiftPmProxyStackProps extends cdk.StackProps {
  /**
   * CodeArtifact domain name
   * @default 'swiftpm-domain'
   */
  readonly codeArtifactDomain?: string;

  /**
   * CodeArtifact repository name
   * @default 'swift-packages'
   */
  readonly codeArtifactRepository?: string;

  /**
   * Token refresh interval in minutes
   * @default 600 (10 hours)
   */
  readonly tokenRefreshIntervalMinutes?: number;
}

export class SwiftPmProxyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: SwiftPmProxyStackProps) {
    super(scope, id, props);

    const domainName = props?.codeArtifactDomain || 'swiftpm-domain';
    const repositoryName = props?.codeArtifactRepository || 'swift-packages';
    const tokenRefreshInterval = props?.tokenRefreshIntervalMinutes || 600; // 10 hours

    // Create CodeArtifact Domain
    const domain = new codeartifact.CfnDomain(this, 'CodeArtifactDomain', {
      domainName: domainName,
    });

    // Create CodeArtifact Repository
    const repository = new codeartifact.CfnRepository(this, 'CodeArtifactRepository', {
      repositoryName: repositoryName,
      domainName: domain.domainName,
      description: 'Swift Package Registry repository',
    });
    repository.addDependency(domain);

    // Create Secrets Manager secret to store the CodeArtifact token
    const tokenSecret = new secretsmanager.Secret(this, 'CodeArtifactTokenSecret', {
      secretName: 'swiftpm-proxy/codeartifact-token',
      description: 'CodeArtifact authentication token (auto-refreshed every 10 hours)',
      secretObjectValue: {
        token: cdk.SecretValue.unsafePlainText(''),
        expiresAt: cdk.SecretValue.unsafePlainText(''),
      },
    });

    // Lambda function to refresh the CodeArtifact token
    const tokenRefresherFunction = new NodejsFunction(this, 'TokenRefresher', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: 'lambda/token-refresher/index.ts',
      handler: 'handler',
      timeout: cdk.Duration.seconds(30),
      environment: {
        SECRET_ARN: tokenSecret.secretArn,
        CODEARTIFACT_DOMAIN: domain.domainName,
        CODEARTIFACT_DOMAIN_OWNER: this.account,
        CODEARTIFACT_REGION: this.region,
      },
      logRetention: logs.RetentionDays.ONE_WEEK,
      bundling: {
        minify: true,
        sourceMap: true,
        externalModules: ['@aws-sdk/*'],
      },
    });

    // Grant permissions to the token refresher Lambda
    tokenSecret.grantWrite(tokenRefresherFunction);

    tokenRefresherFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['codeartifact:GetAuthorizationToken'],
        resources: [domain.attrArn],
      })
    );

    // Add STS permission required for CodeArtifact token generation
    tokenRefresherFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['sts:GetServiceBearerToken'],
        resources: ['*'],
      })
    );

    // Grant read permissions to token refresher role since the token is tied to this role
    tokenRefresherFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'codeartifact:ReadFromRepository',
          'codeartifact:GetRepositoryEndpoint',
          'codeartifact:ListPackages',
          'codeartifact:DescribePackageVersion',
          'codeartifact:GetPackageVersionAsset',
        ],
        resources: ['*'],
      })
    );

    // Create a separate IAM role for publishing packages
    const publisherRole = new iam.Role(this, 'PublisherRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Role for publishing packages to CodeArtifact',
    });

    publisherRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['codeartifact:GetAuthorizationToken'],
        resources: [domain.attrArn],
      })
    );

    publisherRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['sts:GetServiceBearerToken'],
        resources: ['*'],
      })
    );

    publisherRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'codeartifact:PublishPackageVersion',
          'codeartifact:PutPackageMetadata',
          'codeartifact:ReadFromRepository',
          'codeartifact:GetRepositoryEndpoint',
        ],
        resources: ['*'],
      })
    );

    // Schedule the token refresher to run every 10 hours (token is valid for 12 hours)
    const rule = new events.Rule(this, 'TokenRefreshSchedule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(tokenRefreshInterval)),
      description: 'Refresh CodeArtifact token every 10 hours',
    });
    rule.addTarget(new targets.LambdaFunction(tokenRefresherFunction));

    // Invoke the token refresher immediately after deployment using a custom resource
    const initialTokenRefresh = new lambda.Function(this, 'InitialTokenRefresh', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
        const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');

        exports.handler = async (event) => {
          if (event.RequestType === 'Delete') {
            return { PhysicalResourceId: 'InitialTokenRefresh' };
          }

          const lambda = new LambdaClient({});
          const command = new InvokeCommand({
            FunctionName: process.env.TOKEN_REFRESHER_FUNCTION_NAME,
            InvocationType: 'Event',
          });

          await lambda.send(command);
          return { PhysicalResourceId: 'InitialTokenRefresh' };
        };
      `),
      timeout: cdk.Duration.seconds(30),
      environment: {
        TOKEN_REFRESHER_FUNCTION_NAME: tokenRefresherFunction.functionName,
      },
    });

    initialTokenRefresh.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['lambda:InvokeFunction'],
        resources: [tokenRefresherFunction.functionArn],
      })
    );

    const customResourceProvider = new cdk.custom_resources.Provider(this, 'InitialTokenRefreshProvider', {
      onEventHandler: initialTokenRefresh,
      logRetention: logs.RetentionDays.ONE_DAY,
    });

    new cdk.CustomResource(this, 'TriggerInitialTokenRefresh', {
      serviceToken: customResourceProvider.serviceToken,
    });

    // Lambda function to proxy Swift Package Registry requests
    const proxyFunction = new NodejsFunction(this, 'ProxyFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: 'lambda/proxy/index.ts',
      handler: 'handler',
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      environment: {
        SECRET_ARN: tokenSecret.secretArn,
        CODEARTIFACT_DOMAIN: domain.domainName,
        CODEARTIFACT_DOMAIN_OWNER: this.account,
        CODEARTIFACT_REPOSITORY: repository.repositoryName,
        CODEARTIFACT_REGION: this.region,
      },
      logRetention: logs.RetentionDays.ONE_WEEK,
      bundling: {
        minify: true,
        sourceMap: true,
        externalModules: ['@aws-sdk/*'],
      },
    });

    // Grant read permissions to the proxy Lambda
    tokenSecret.grantRead(proxyFunction);

    proxyFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'codeartifact:GetRepositoryEndpoint',
          'codeartifact:ReadFromRepository',
        ],
        resources: [repository.attrArn],
      })
    );

    // Create API Gateway REST API
    const api = new apigateway.RestApi(this, 'SwiftPmProxyApi', {
      restApiName: 'Swift Package Manager Proxy',
      description: 'Proxy for Swift Package Registry backed by CodeArtifact',
      deployOptions: {
        stageName: 'v1',
        loggingLevel: apigateway.MethodLoggingLevel.INFO,
        dataTraceEnabled: true,
        metricsEnabled: true,
      },
      binaryMediaTypes: [
        'application/zip',
        'application/gzip',
        'application/x-gzip',
        'application/octet-stream',
        'application/x-tar',
        'application/x-compressed',
        // Swift Package Registry specific media types
        'application/vnd.swift.registry.v1+zip',
      ],
    });

    // Create Lambda integration
    const integration = new apigateway.LambdaIntegration(proxyFunction, {
      proxy: true,
      allowTestInvoke: true,
    });

    // Add proxy resource to catch all Swift Package Registry API paths
    // Swift Package Registry read operations use GET only:
    // GET /{scope}/{package} - List package releases
    // GET /{scope}/{package}/{version} - Get release metadata
    // GET /{scope}/{package}/{version}/Package.swift - Get manifest
    // etc.
    const proxyResource = api.root.addProxy({
      defaultIntegration: integration,
      anyMethod: false, // Restrict to GET only for read-only proxy
    });

    // Allow GET method for read operations on proxy resource
    proxyResource.addMethod('GET');

    // Create mock integration that returns 405 Method Not Allowed for unsupported methods
    const errorResponse = JSON.stringify({
      error: 'Method Not Allowed',
      message: 'This proxy only supports GET requests for read operations',
    });

    const mock405Integration = new apigateway.MockIntegration({
      passthroughBehavior: apigateway.PassthroughBehavior.NEVER,
      requestTemplates: {
        'application/json': JSON.stringify({ statusCode: 405 }),
        'application/x-www-form-urlencoded': JSON.stringify({ statusCode: 405 }),
        'text/plain': JSON.stringify({ statusCode: 405 }),
      },
      integrationResponses: [
        {
          statusCode: '405',
          responseTemplates: {
            'application/json': errorResponse,
          },
          responseParameters: {
            'method.response.header.Allow': "'GET'",
            'method.response.header.Content-Type': "'application/json'",
          },
        },
      ],
    });

    // Add 405 response for unsupported HTTP methods
    const unsupportedMethods = ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
    const methodResponseParams = {
      methodResponses: [
        {
          statusCode: '405',
          responseParameters: {
            'method.response.header.Allow': true,
            'method.response.header.Content-Type': true,
          },
        },
      ],
    };

    for (const method of unsupportedMethods) {
      // Add to proxy resource (/{proxy+})
      proxyResource.addMethod(method, mock405Integration, methodResponseParams);
    }

    // Outputs
    new cdk.CfnOutput(this, 'ApiEndpoint', {
      value: api.url,
      description: 'Swift Package Manager Proxy API endpoint',
    });

    new cdk.CfnOutput(this, 'CodeArtifactDomainName', {
      value: domain.domainName,
      description: 'CodeArtifact domain name',
    });

    new cdk.CfnOutput(this, 'CodeArtifactRepositoryName', {
      value: repository.repositoryName,
      description: 'CodeArtifact repository name',
    });

    new cdk.CfnOutput(this, 'SecretArn', {
      value: tokenSecret.secretArn,
      description: 'ARN of the secret storing the CodeArtifact token',
    });

    new cdk.CfnOutput(this, 'PublisherRoleArn', {
      value: publisherRole.roleArn,
      description: 'ARN of the IAM role for publishing packages (assume this role to publish)',
    });
  }
}
