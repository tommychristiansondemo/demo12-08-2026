import * as path from 'path';
import {
  Stack, StackProps, Duration, RemovalPolicy, CfnOutput, Tags,
  aws_cognito as cognito,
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
  aws_wafv2 as wafv2,
  aws_cloudwatch as cw,
  aws_apigatewayv2 as apigw,
  aws_apigatewayv2_integrations as integrations,
  aws_apigatewayv2_authorizers as authorizers,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';

export interface GuardStackProps extends StackProps {
  domainName: string; // awsteach.com
  hostName: string;   // www
  insightsHostName: string; // insights (the separate Build Insights app)
}

export class ClauseSchemaGuardStack extends Stack {
  // Shared with the Build Insights stack (read-only there).
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;
  readonly auditTable: ddb.TableV2;
  readonly webAclArn: string;
  readonly logSources: Record<string, logs.LogGroup>;

  constructor(scope: Construct, id: string, props: GuardStackProps) {
    super(scope, id, props);
    const fqdn = `${props.hostName}.${props.domainName}`;
    Tags.of(this).add('app', 'clause-schema-guard');
    Tags.of(this).add('environment', 'demo');

    const lambdaDefaults = {
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      tracing: lambda.Tracing.ACTIVE,
      loggingFormat: lambda.LoggingFormat.JSON,
    };
    const logGroup = (name: string) => new logs.LogGroup(this, `${name}Logs`, {
      retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY,
    });

    const preSignUpLogs = logGroup('PreSignUp');
    const postConfirmLogs = logGroup('PostConfirm');
    const apiLogs = logGroup('Api');

    // ---------------------------------------------------------------- Auth (Cognito)
    const preSignUp = new lambda.Function(this, 'PreSignUpFn', {
      ...lambdaDefaults, handler: 'pre_signup.handler', timeout: Duration.seconds(5),
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda/auth')), logGroup: preSignUpLogs,
    });
    const postConfirm = new lambda.Function(this, 'PostConfirmFn', {
      ...lambdaDefaults, handler: 'post_confirmation.handler', timeout: Duration.seconds(5),
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda/auth')), logGroup: postConfirmLogs,
    });
    // Scoped to user pools in this account/region (a direct pool ARN would create a circular dependency).
    postConfirm.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cognito-idp:AdminAddUserToGroup'],
      resources: [this.formatArn({ service: 'cognito-idp', resource: 'userpool', resourceName: '*' })],
    }));

    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'clause-schema-guard-users',
      selfSignUpEnabled: true,
      signInAliases: { username: true },          // no email collected
      signInCaseSensitive: false,
      autoVerify: {},                             // no email/phone verification (demo)
      mfa: cognito.Mfa.OFF,
      accountRecovery: cognito.AccountRecovery.NONE,
      passwordPolicy: {                           // Cognito's minimum allowed policy
        minLength: 6, requireLowercase: false, requireUppercase: false,
        requireDigits: false, requireSymbols: false, tempPasswordValidity: Duration.days(1),
      },
      customAttributes: { role: new cognito.StringAttribute({ minLen: 3, maxLen: 32, mutable: false }) },
      lambdaTriggers: { preSignUp, postConfirmation: postConfirm },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    for (const [group, desc, precedence] of [
      ['compliance-admin', 'Manage rulesets; view the organization-wide audit trail', 1],
      ['developer', 'Validate payloads; view own validation history', 2],
    ] as const) {
      new cognito.CfnUserPoolGroup(this, `Group-${group}`, {
        userPoolId: userPool.userPoolId, groupName: group, description: desc, precedence,
      });
    }
    const roleAttr = new cognito.ClientAttributes().withCustomAttributes('role');
    const userPoolClient = userPool.addClient('WebClient', {
      userPoolClientName: 'web',
      generateSecret: false,
      authFlows: { userPassword: true },
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(1),
      enableTokenRevocation: true,
      readAttributes: roleAttr,
      writeAttributes: roleAttr, // immutable after sign-up (mutable: false)
    });

    // ---------------------------------------------------------------- Data (DynamoDB)
    const rulesetsTable = new ddb.TableV2(this, 'RulesetsTable', {
      partitionKey: { name: 'rulesetId', type: ddb.AttributeType.STRING },
      billing: ddb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: false,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const auditTable = new ddb.TableV2(this, 'AuditTable', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      sortKey: { name: 'sk', type: ddb.AttributeType.STRING },
      billing: ddb.Billing.onDemand(),
      timeToLiveAttribute: 'expiresAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      globalSecondaryIndexes: [{
        indexName: 'byActor',
        partitionKey: { name: 'actorSub', type: ddb.AttributeType.STRING },
        sortKey: { name: 'sk', type: ddb.AttributeType.STRING },
      }],
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // ---------------------------------------------------------------- API (Lambda + HTTP API)
    const apiFn = new lambda.Function(this, 'ApiFn', {
      ...lambdaDefaults,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda/api'), { exclude: ['__pycache__'] }),
      memorySize: 512,
      timeout: Duration.seconds(10),
      logGroup: apiLogs,
      environment: {
        RULESETS_TABLE: rulesetsTable.tableName,
        AUDIT_TABLE: auditTable.tableName,
        ADMIN_GROUP: 'compliance-admin',
        DEV_GROUP: 'developer',
        AUDIT_TTL_DAYS: '90',
        APP_VERSION: '1.0.0',
      },
    });
    // Least privilege: CRUD on rulesets; audit trail is append + read only (no update/delete).
    apiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem',
        'dynamodb:Scan', 'dynamodb:DescribeTable'],
      resources: [rulesetsTable.tableArn],
    }));
    apiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:PutItem', 'dynamodb:Query'],
      resources: [auditTable.tableArn, `${auditTable.tableArn}/index/byActor`],
    }));

    const httpApi = new apigw.HttpApi(this, 'HttpApi', {
      apiName: 'clause-schema-guard-api',
      createDefaultStage: false,
    });
    const stage = httpApi.addStage('DefaultStage', {
      stageName: '$default', autoDeploy: true,
      throttle: { rateLimit: 50, burstLimit: 100 }, // API-wide rate limiting
    });
    const accessLogs = logGroup('ApiAccess');
    (stage.node.defaultChild as apigw.CfnStage).accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: '$context.requestId', ip: '$context.identity.sourceIp', user: '$context.authorizer.claims.username',
        method: '$context.httpMethod', path: '$context.path', status: '$context.status',
        latencyMs: '$context.responseLatency', authError: '$context.authorizer.error', time: '$context.requestTime',
      }),
    };
    const integration = new integrations.HttpLambdaIntegration('ApiIntegration', apiFn);
    const jwtAuth = new authorizers.HttpUserPoolAuthorizer('CognitoAuthorizer', userPool, {
      userPoolClients: [userPoolClient],
    });
    httpApi.addRoutes({ path: '/api/health', methods: [apigw.HttpMethod.GET], integration });
    const secured: [string, apigw.HttpMethod[]][] = [
      ['/api/me', [apigw.HttpMethod.GET]],
      ['/api/rulesets', [apigw.HttpMethod.GET, apigw.HttpMethod.POST]],
      ['/api/rulesets/{id}', [apigw.HttpMethod.GET, apigw.HttpMethod.PUT, apigw.HttpMethod.DELETE]],
      ['/api/validate', [apigw.HttpMethod.POST]],
      ['/api/audit', [apigw.HttpMethod.GET]],
    ];
    for (const [p, methods] of secured) {
      httpApi.addRoutes({ path: p, methods, integration, authorizer: jwtAuth });
    }

    // ---------------------------------------------------------------- Edge (WAF, CloudFront, TLS, DNS)
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: props.domainName });
    const certificate = new acm.Certificate(this, 'Certificate', {
      domainName: fqdn, validation: acm.CertificateValidation.fromDns(zone),
    });

    const managedRule = (name: string, priority: number, overrides: string[] = []): wafv2.CfnWebACL.RuleProperty => ({
      name, priority, overrideAction: { none: {} },
      statement: { managedRuleGroupStatement: {
        vendorName: 'AWS', name,
        ruleActionOverrides: overrides.map((n) => ({ name: n, actionToUse: { count: {} } })),
      } },
      visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: name },
    });
    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: 'clause-schema-guard' },
      rules: [
        {
          name: 'RateLimitPerIp', priority: 0, action: { block: {} },
          statement: { rateBasedStatement: { limit: 2000, aggregateKeyType: 'IP' } },
          visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: 'RateLimitPerIp' },
        },
        managedRule('AWSManagedRulesAmazonIpReputationList', 1),
        // Body size is enforced by the API (64 KB), so the 8 KB managed body-size rule only counts.
        managedRule('AWSManagedRulesCommonRuleSet', 2, ['SizeRestrictions_BODY']),
        managedRule('AWSManagedRulesKnownBadInputsRuleSet', 3),
      ],
    });

    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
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
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cf.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cf.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
      },
    });

    const distribution = new cf.Distribution(this, 'Distribution', {
      comment: 'Clause & Schema Guard',
      domainNames: [fqdn],
      certificate,
      minimumProtocolVersion: cf.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cf.HttpVersion.HTTP2_AND_3,
      priceClass: cf.PriceClass.PRICE_CLASS_ALL, // students join from the US, Europe and India
      defaultRootObject: 'index.html',
      webAclId: webAcl.attrArn,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: headers,
        compress: true,
      },
      additionalBehaviors: {
        '/api/*': {
          origin: new origins.HttpOrigin(`${httpApi.apiId}.execute-api.${this.region}.amazonaws.com`, {
            protocolPolicy: cf.OriginProtocolPolicy.HTTPS_ONLY,
          }),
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
        s3deploy.Source.asset(path.join(__dirname, '../frontend')),
        s3deploy.Source.jsonData('config.json', {
          region: this.region, userPoolId: userPool.userPoolId, clientId: userPoolClient.userPoolClientId,
          insightsUrl: `https://${props.insightsHostName}.${props.domainName}`,
        }),
      ],
      distribution,
      distributionPaths: ['/*'],
      memoryLimit: 512,
    });

    const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
    new route53.ARecord(this, 'WwwA', { zone, recordName: props.hostName, target });
    new route53.AaaaRecord(this, 'WwwAAAA', { zone, recordName: props.hostName, target });

    // ---------------------------------------------------------------- Observability
    new cw.Alarm(this, 'ApiFnErrors', {
      alarmDescription: 'API Lambda is throwing errors',
      metric: apiFn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 5, evaluationPeriods: 1, treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    });
    new cw.Alarm(this, 'Api5xx', {
      alarmDescription: 'HTTP API is returning 5xx responses',
      metric: new cw.Metric({
        namespace: 'AWS/ApiGateway', metricName: '5xx', statistic: 'Sum', period: Duration.minutes(5),
        dimensionsMap: { ApiId: httpApi.apiId, Stage: '$default' },
      }),
      threshold: 5, evaluationPeriods: 1, treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    });

    this.userPool = userPool;
    this.userPoolClient = userPoolClient;
    this.auditTable = auditTable;
    this.webAclArn = webAcl.attrArn;
    this.logSources = {
      app_api: apiLogs, app_api_access: accessLogs,
      app_signup: preSignUpLogs, app_role_assignment: postConfirmLogs,
    };

    new CfnOutput(this, 'Url', { value: `https://${fqdn}` });
    new CfnOutput(this, 'CloudFrontDomain', { value: distribution.distributionDomainName });
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new CfnOutput(this, 'ApiEndpoint', { value: httpApi.apiEndpoint });
    new CfnOutput(this, 'SiteBucketName', { value: siteBucket.bucketName });
  }
}
