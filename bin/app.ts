#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { ClauseSchemaGuardStack } from '../lib/stack';
import { BuildInsightsStack } from '../lib/insights-stack';

const app = new App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-east-1' };
const domainName = app.node.tryGetContext('domainName') ?? 'awsteach.com';
const insightsHostName = app.node.tryGetContext('insightsHostName') ?? 'insights';

const guard = new ClauseSchemaGuardStack(app, 'ClauseSchemaGuard', {
  env,
  domainName,
  insightsHostName,
  hostName: app.node.tryGetContext('hostName') ?? 'www',
  description: 'Clause & Schema Guard - compliance validation for legal metadata, retention rules and API schemas',
});

new BuildInsightsStack(app, 'ClauseSchemaGuardInsights', {
  env,
  domainName,
  hostName: insightsHostName,
  mainUrl: `https://${app.node.tryGetContext('hostName') ?? 'www'}.${domainName}`,
  guard,
  description: 'Build Insights - chatbot, logs and design information about the class demo deployment',
});
