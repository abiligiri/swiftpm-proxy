#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { SwiftPmProxyStack } from '../lib/swiftpm-proxy-stack';

const app = new cdk.App();

new SwiftPmProxyStack(app, 'SwiftPmProxyStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'us-east-1',
  },
  description: 'Serverless proxy for Swift Package Registry backed by AWS CodeArtifact',
});

app.synth();
