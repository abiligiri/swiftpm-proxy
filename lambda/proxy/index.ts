import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  CodeartifactClient,
  GetRepositoryEndpointCommand,
  PackageFormat,
} from '@aws-sdk/client-codeartifact';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';

interface TokenData {
  token: string;
  expiresAt: string;
}

// Cache for repository endpoint and token
let cachedEndpoint: string | null = null;
let cachedToken: TokenData | null = null;

async function getCodeArtifactToken(region: string, secretArn: string): Promise<TokenData> {
  // Check if cached token is still valid (with 5 minute buffer)
  if (cachedToken) {
    const expiresAt = new Date(cachedToken.expiresAt);
    const now = new Date();
    const bufferMs = 5 * 60 * 1000; // 5 minutes

    if (expiresAt.getTime() - now.getTime() > bufferMs) {
      console.log('Using cached token');
      return cachedToken;
    }
  }

  console.log('Fetching fresh token from Secrets Manager');
  const client = new SecretsManagerClient({ region });
  const command = new GetSecretValueCommand({ SecretId: secretArn });

  const response = await client.send(command);
  if (!response.SecretString) {
    throw new Error('Secret value is empty');
  }

  cachedToken = JSON.parse(response.SecretString) as TokenData;
  return cachedToken;
}

async function getRepositoryEndpoint(
  region: string,
  domain: string,
  domainOwner: string,
  repository: string
): Promise<string> {
  if (cachedEndpoint) {
    console.log('Using cached repository endpoint');
    return cachedEndpoint;
  }

  console.log('Fetching repository endpoint from CodeArtifact');
  const client = new CodeartifactClient({ region });
  const command = new GetRepositoryEndpointCommand({
    domain,
    domainOwner,
    repository,
    format: PackageFormat.SWIFT,
  });

  const response = await client.send(command);
  if (!response.repositoryEndpoint) {
    throw new Error('Repository endpoint not found');
  }

  cachedEndpoint = response.repositoryEndpoint;
  return cachedEndpoint;
}

export const handler = async (
  event: APIGatewayProxyEvent
): Promise<APIGatewayProxyResult> => {
  console.log('Received request:', {
    path: event.path,
    method: event.httpMethod,
    headers: event.headers,
  });

  // Read-only proxy: only allow GET requests
  if (event.httpMethod !== 'GET') {
    console.warn(`Rejected ${event.httpMethod} request - only GET is allowed`);
    return {
      statusCode: 405,
      headers: {
        'Content-Type': 'application/json',
        Allow: 'GET',
      },
      body: JSON.stringify({
        error: 'Method Not Allowed',
        message: 'This proxy only supports GET requests for read operations',
      }),
    };
  }

  try {
    const region = process.env.CODEARTIFACT_REGION!;
    const secretArn = process.env.SECRET_ARN!;
    const domain = process.env.CODEARTIFACT_DOMAIN!;
    const domainOwner = process.env.CODEARTIFACT_DOMAIN_OWNER!;
    const repository = process.env.CODEARTIFACT_REPOSITORY!;

    // Get the CodeArtifact token and endpoint
    const [tokenData, endpoint] = await Promise.all([
      getCodeArtifactToken(region, secretArn),
      getRepositoryEndpoint(region, domain, domainOwner, repository),
    ]);

    // Build the target URL
    const path = event.path.startsWith('/') ? event.path.slice(1) : event.path;
    let queryString = '';
    if (event.queryStringParameters) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(event.queryStringParameters)) {
        if (value !== null && value !== undefined) {
          params.append(key, value);
        }
      }
      const paramString = params.toString();
      if (paramString) {
        queryString = '?' + paramString;
      }
    }
    const targetUrl = `${endpoint}${path}${queryString}`;

    console.log('Proxying request to:', targetUrl);

    // Prepare headers for CodeArtifact
    const headers: Record<string, string> = {
      Authorization: `Bearer ${tokenData.token}`,
      'User-Agent': event.headers['User-Agent'] || 'SwiftPM-Proxy/1.0',
    };

    // Forward relevant headers from the client
    // Note: We do NOT forward Accept-Encoding because:
    // 1. If we forward it, CodeArtifact may return gzip-compressed content
    // 2. Node.js fetch() automatically decompresses gzip responses
    // 3. This changes the checksum, causing Swift PM to reject the package
    // By not forwarding Accept-Encoding, CodeArtifact returns uncompressed content
    const headersToForward = ['Accept', 'Content-Type'];
    for (const header of headersToForward) {
      const headerValue = event.headers[header] || event.headers[header.toLowerCase()];
      if (headerValue) {
        headers[header] = headerValue;
      }
    }

    // Make the GET request to CodeArtifact
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers,
    });
    console.log('CodeArtifact response status:', response.status);

    // Get response body
    const contentType = response.headers.get('content-type') || '';

    // Detect binary content based on content-type
    // Text content includes: JSON, plain text, Swift files, etc.
    // Binary content includes: zip, gzip, octet-stream, etc.
    const isTextContent =
      contentType.includes('application/json') ||
      contentType.includes('text/') ||
      contentType.includes('application/swift') ||
      contentType === '';  // Empty content-type, treat as text for safety

    const isBinary = !isTextContent;

    let body: string;
    let isBase64Encoded = false;

    if (isBinary) {
      const buffer = await response.arrayBuffer();
      body = Buffer.from(buffer).toString('base64');
      isBase64Encoded = true;
      console.log(`Binary response: ${buffer.byteLength} bytes, content-type: ${contentType}`);
    } else {
      body = await response.text();
      console.log(`Text response: ${body.length} characters, content-type: ${contentType}`);
    }

    // Build response headers
    const responseHeaders: Record<string, string> = {
      'Content-Type': contentType,
    };

    // Forward certain headers from CodeArtifact response
    // Note: Content-Length and Content-Encoding are excluded because API Gateway
    // handles them automatically when using isBase64Encoded
    const responseHeadersToForward = [
      'Content-Version',
      'ETag',
      'Last-Modified',
      'Cache-Control',
    ];

    for (const header of responseHeadersToForward) {
      const value = response.headers.get(header);
      if (value) {
        responseHeaders[header] = value;
      }
    }

    return {
      statusCode: response.status,
      headers: responseHeaders,
      body,
      isBase64Encoded,
    };
  } catch (error) {
    console.error('Error proxying request:', error);

    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        error: 'Internal Server Error',
        message: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};
