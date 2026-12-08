import * as path from 'path';
import {
  Stack, StackProps, Duration, RemovalPolicy, CfnOutput, Tags, ArnFormat,
  aws_dynamodb as ddb,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_iam as iam,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_cloudfront as cf,
  aws_cloudfront_origins as origins,
  aws_certificatemanager as acm,
  aws_route53 as route53,
  aws_route53_targets as targets,
  aws_apigatewayv2 as apigw,
  aws_apigatewayv2_integrations as integrations,
  aws_apigatewayv2_authorizers as authorizers,
  aws_appconfig as appconfig,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { ClauseSchemaGuardStack } from './stack';

// The eight candidates (see insights/api/models.py). "us." IDs are cross-region inference profiles.
const MODEL_IDS = [
  'us.anthropic.claude-opus-4-6-v1',
  'us.anthropic.claude-sonnet-4-6',
  'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  'us.amazon.nova-2-lite-v1:0',
  'us.meta.llama4-maverick-17b-instruct-v1:0',
  'mistral.mistral-large-3-675b-instruct',
  'openai.gpt-oss-120b-1:0',
  'deepseek.v3.2',
];

export interface InsightsStackProps extends StackProps {
  domainName: string;
  hostName: string;
  mainUrl: string;
  guard: ClauseSchemaGuardStack;
}

/** A separate application: its own buckets, API, functions, CDN and DNS name.
 *  It shares only the Cognito user pool (single sign-on) and the WAF web ACL. */
export class BuildInsightsStack extends Stack {
  constructor(scope: Construct, id: string, props: InsightsStackProps) {
    super(scope, id, props);
    const { guard } = props;
    const fqdn = `${props.hostName}.${props.domainName}`;
    Tags.of(this).add('app', 'build-insights');
    Tags.of(this).add('environment', 'demo');

    const logGroup = (name: string) => new logs.LogGroup(this, `${name}Logs`, {
      retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY,
    });
    const privateBucket = (name: string) => new s3.Bucket(this, name, {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const knowledgeBucket = privateBucket('KnowledgeBucket'); // holds projectknowledge.md
    const siteBucket = privateBucket('SiteBucket');

    const jobs = new ddb.TableV2(this, 'JobsTable', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billing: ddb.Billing.onDemand(),
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const apiLogs = logGroup('Api');
    const accessLogs = logGroup('ApiAccess');
    const llmLogs = logGroup('ChatbotLlm'); // prompts, reasoning, answers
    const benchmarkLogs = logGroup('BenchmarkLlm');

    const sources: Record<string, logs.LogGroup> = {
      ...guard.logSources,
      insights_api: apiLogs,
      insights_api_access: accessLogs,
      chatbot_llm: llmLogs,
      benchmark_llm: benchmarkLogs,
    };

    // ---------------------------------------------------------------- AWS AppConfig (model routing)
    const configApp = new appconfig.CfnApplication(this, 'RoutingApplication', { name: 'build-insights' });
    const configEnv = new appconfig.CfnEnvironment(this, 'RoutingEnvironment', {
      applicationId: configApp.ref, name: 'demo',
    });
    const configProfile = new appconfig.CfnConfigurationProfile(this, 'RoutingProfile', {
      applicationId: configApp.ref, name: 'model-routing', locationUri: 'hosted',
      description: 'Quality/cost/latency weights and the live model',
      validators: [{ type: 'JSON_SCHEMA', content: JSON.stringify({
        type: 'object',
        required: ['weights', 'activeModelId', 'candidateModelIds'],
        properties: {
          weights: {
            type: 'object', required: ['quality', 'cost', 'latency'],
            properties: Object.fromEntries(['quality', 'cost', 'latency']
              .map((k) => [k, { type: 'integer', minimum: 0, maximum: 100 }])),
          },
          activeModelId: { type: 'string', enum: MODEL_IDS },
          candidateModelIds: { type: 'array', items: { type: 'string' } },
          minimumQuality: { type: 'number' },
          switchMargin: { type: 'number' },
        },
      }) }],
    });
    const configStrategy = new appconfig.CfnDeploymentStrategy(this, 'RoutingStrategy', {
      name: 'build-insights-immediate', deploymentDurationInMinutes: 0, finalBakeTimeInMinutes: 0,
      growthFactor: 100, replicateTo: 'NONE',
    });

    const code = lambda.Code.fromAsset(path.join(__dirname, '../insights/api'), { exclude: ['__pycache__'] });
    const common = {
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      tracing: lambda.Tracing.ACTIVE,
      code,
    };
    const environment = {
      JOBS_TABLE: jobs.tableName,
      KNOWLEDGE_BUCKET: knowledgeBucket.bucketName,
      AUDIT_TABLE: guard.auditTable.tableName,
      STACKS: `${guard.stackName},${this.stackName}`,
      LOG_GROUPS: this.toJsonString(
        Object.fromEntries(Object.entries(sources).map(([k, g]) => [k, g.logGroupName]))),
      APPCONFIG_APPLICATION: configApp.ref,
      APPCONFIG_ENVIRONMENT: configEnv.attrEnvironmentId,
      APPCONFIG_PROFILE: configProfile.attrConfigurationProfileId,
      APPCONFIG_STRATEGY: configStrategy.attrId,
    };

    const workerFn = new lambda.Function(this, 'ChatWorkerFn', {
      ...common,
      handler: 'worker.handler',
      memorySize: 1024,
      timeout: Duration.minutes(5),
      retryAttempts: 0, // never pay for the same question twice
      logGroup: llmLogs,
      environment,
    });
    const benchmarkFn = new lambda.Function(this, 'ModelBenchmarkFn', {
      ...common,
      handler: 'benchmark.handler',
      memorySize: 1024,
      timeout: Duration.minutes(15),
      retryAttempts: 0,
      logGroup: benchmarkLogs,
      environment,
    });
    const apiFn = new lambda.Function(this, 'InsightsApiFn', {
      ...common,
      handler: 'api.handler',
      memorySize: 512,
      timeout: Duration.seconds(25),
      logGroup: apiLogs,
      environment: {
        ...environment,
        WORKER_FUNCTION: workerFn.functionName,
        BENCHMARK_FUNCTION: benchmarkFn.functionName,
        USER_HOURLY_LIMIT: '30',
        GLOBAL_DAILY_LIMIT: '300',
      },
    });

    // ---------------------------------------------------------------- Least-privilege IAM
    for (const fn of [apiFn, workerFn, benchmarkFn]) {
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['logs:FilterLogEvents'],
        resources: Object.values(sources).map((g) => g.logGroupArn),
      }));
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['cloudformation:ListStackResources', 'cloudformation:DescribeStackEvents'],
        resources: [guard.stackName, this.stackName].map((name) => this.formatArn({
          service: 'cloudformation', resource: 'stack', resourceName: `${name}/*`,
        })),
      }));
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['dynamodb:Query'], resources: [guard.auditTable.tableArn],
      }));
      knowledgeBucket.grantRead(fn, 'projectknowledge.md');
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem',
          'dynamodb:Scan'],
        resources: [jobs.tableArn],
      }));
      // Read the deployed routing configuration.
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['appconfig:StartConfigurationSession', 'appconfig:GetLatestConfiguration'],
        resources: [this.formatArn({ service: 'appconfig', resource: 'application',
          resourceName: `${configApp.ref}/environment/${configEnv.attrEnvironmentId}/configuration/${configProfile.attrConfigurationProfileId}` })],
      }));
    }
    // Only the API (slider button) and the benchmark may change the routing configuration.
    const appArn = this.formatArn({ service: 'appconfig', resource: 'application', resourceName: configApp.ref });
    for (const fn of [apiFn, benchmarkFn]) {
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['appconfig:CreateHostedConfigurationVersion', 'appconfig:StartDeployment'],
        resources: [
          appArn,
          `${appArn}/environment/${configEnv.attrEnvironmentId}`,
          `${appArn}/configurationprofile/${configProfile.attrConfigurationProfileId}`,
          this.formatArn({ service: 'appconfig', resource: 'deploymentstrategy', resourceName: configStrategy.attrId }),
        ],
      }));
    }
    benchmarkFn.grantInvoke(apiFn);
    workerFn.grantInvoke(apiFn);
    const usRegions = ['us-east-1', 'us-east-2', 'us-west-2'];
    const modelArns = MODEL_IDS.flatMap((id) => {
      const profile = id.startsWith('us.');
      const model = profile ? id.slice(3) : id;
      const foundation = (profile ? usRegions : ['us-east-1']).map((region) => this.formatArn({
        service: 'bedrock', region, account: '', resource: 'foundation-model',
        resourceName: model, arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
      }));
      return profile
        ? [this.formatArn({ service: 'bedrock', resource: 'inference-profile', resourceName: id }), ...foundation]
        : foundation;
    });
    for (const fn of [workerFn, benchmarkFn]) {
      fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: modelArns }));
    }

    // ---------------------------------------------------------------- API
    const httpApi = new apigw.HttpApi(this, 'HttpApi', { apiName: 'build-insights-api', createDefaultStage: false });
    const stage = httpApi.addStage('DefaultStage', {
      stageName: '$default', autoDeploy: true, throttle: { rateLimit: 20, burstLimit: 60 },
    });
    (stage.node.defaultChild as apigw.CfnStage).accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: '$context.requestId', user: '$context.authorizer.claims.username', method: '$context.httpMethod',
        path: '$context.path', status: '$context.status', latencyMs: '$context.responseLatency',
        time: '$context.requestTime',
      }),
    };
    const integration = new integrations.HttpLambdaIntegration('InsightsIntegration', apiFn);
    const jwtAuth = new authorizers.HttpUserPoolAuthorizer('InsightsAuthorizer', guard.userPool, {
      userPoolClients: [guard.userPoolClient],
    });
    httpApi.addRoutes({ path: '/api/health', methods: [apigw.HttpMethod.GET], integration });
    httpApi.addRoutes({ path: '/api/chat', methods: [apigw.HttpMethod.POST], integration, authorizer: jwtAuth });
    for (const p of ['/api/routing', '/api/benchmark']) {
      httpApi.addRoutes({ path: p, methods: [apigw.HttpMethod.POST], integration, authorizer: jwtAuth });
    }
    for (const p of ['/api/routing', '/api/benchmark', '/api/chat/{id}', '/api/knowledge', '/api/sources', '/api/logs', '/api/reasoning',
      '/api/audit', '/api/inventory', '/api/deployments']) {
      httpApi.addRoutes({ path: p, methods: [apigw.HttpMethod.GET], integration, authorizer: jwtAuth });
    }

    // ---------------------------------------------------------------- CDN, TLS, DNS
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: props.domainName });
    const certificate = new acm.Certificate(this, 'Certificate', {
      domainName: fqdn, validation: acm.CertificateValidation.fromDns(zone),
    });
    const headers = new cf.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          override: true,
          contentSecurityPolicy: [
            "default-src 'self'",
            `connect-src 'self' https://cognito-idp.${this.region}.amazonaws.com`,
            "img-src 'self' data:", "style-src 'self'", "script-src 'self'",
            "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'", "form-action 'self'",
          ].join('; '),
        },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cf.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cf.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
      },
    });
    const distribution = new cf.Distribution(this, 'Distribution', {
      comment: 'Build Insights',
      domainNames: [fqdn],
      certificate,
      minimumProtocolVersion: cf.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cf.HttpVersion.HTTP2_AND_3,
      defaultRootObject: 'index.html',
      webAclId: guard.webAclArn,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: headers,
      },
      additionalBehaviors: {
        '/api/*': {
          origin: new origins.HttpOrigin(`${httpApi.apiId}.execute-api.${this.region}.amazonaws.com`),
          viewerProtocolPolicy: cf.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cf.AllowedMethods.ALLOW_ALL,
          cachePolicy: cf.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cf.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: headers,
        },
      },
    });
    new s3deploy.BucketDeployment(this, 'DeploySite', {
      destinationBucket: siteBucket,
      sources: [
        s3deploy.Source.asset(path.join(__dirname, '../insights/frontend')),
        s3deploy.Source.jsonData('config.json', {
          region: this.region, clientId: guard.userPoolClient.userPoolClientId, mainUrl: props.mainUrl,
        }),
      ],
      distribution,
      distributionPaths: ['/*'],
      memoryLimit: 512,
    });
    const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
    new route53.ARecord(this, 'InsightsA', { zone, recordName: props.hostName, target });
    new route53.AaaaRecord(this, 'InsightsAAAA', { zone, recordName: props.hostName, target });

    new CfnOutput(this, 'Url', { value: `https://${fqdn}` });
    new CfnOutput(this, 'KnowledgeBucketName', { value: knowledgeBucket.bucketName });
    new CfnOutput(this, 'BenchmarkFunctionName', { value: benchmarkFn.functionName });
    new CfnOutput(this, 'AppConfigApplicationId', { value: configApp.ref });
    new CfnOutput(this, 'AppConfigEnvironmentId', { value: configEnv.attrEnvironmentId });
    new CfnOutput(this, 'AppConfigProfileId', { value: configProfile.attrConfigurationProfileId });
    new CfnOutput(this, 'AppConfigStrategyId', { value: configStrategy.attrId });
    new CfnOutput(this, 'JobsTableName', { value: jobs.tableName });
  }
}
