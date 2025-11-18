import {
  CodeartifactClient,
  GetAuthorizationTokenCommand,
} from '@aws-sdk/client-codeartifact';
import {
  SecretsManagerClient,
  UpdateSecretCommand,
} from '@aws-sdk/client-secrets-manager';

interface TokenData {
  token: string;
  expiresAt: string;
}

export const handler = async (): Promise<void> => {
  const secretArn = process.env.SECRET_ARN!;
  const domain = process.env.CODEARTIFACT_DOMAIN!;
  const domainOwner = process.env.CODEARTIFACT_DOMAIN_OWNER!;
  const region = process.env.CODEARTIFACT_REGION!;

  console.log('Starting CodeArtifact token refresh...');
  console.log(`Domain: ${domain}, Owner: ${domainOwner}, Region: ${region}`);

  try {
    // Get CodeArtifact authorization token
    const codeartifactClient = new CodeartifactClient({ region });
    const getTokenCommand = new GetAuthorizationTokenCommand({
      domain,
      domainOwner,
      durationSeconds: 43200, // 12 hours (maximum allowed)
    });

    const tokenResponse = await codeartifactClient.send(getTokenCommand);

    if (!tokenResponse.authorizationToken || !tokenResponse.expiration) {
      throw new Error('Failed to retrieve authorization token from CodeArtifact');
    }

    console.log(`Token retrieved, expires at: ${tokenResponse.expiration.toISOString()}`);

    // Store the token in Secrets Manager
    const secretsClient = new SecretsManagerClient({ region });
    const tokenData: TokenData = {
      token: tokenResponse.authorizationToken,
      expiresAt: tokenResponse.expiration.toISOString(),
    };

    const updateSecretCommand = new UpdateSecretCommand({
      SecretId: secretArn,
      SecretString: JSON.stringify(tokenData),
    });

    await secretsClient.send(updateSecretCommand);

    console.log('Token successfully stored in Secrets Manager');
    console.log(`Next refresh should occur before: ${tokenResponse.expiration.toISOString()}`);
  } catch (error) {
    console.error('Error refreshing CodeArtifact token:', error);
    throw error;
  }
};
