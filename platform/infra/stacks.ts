import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as codebuild from "aws-cdk-lib/aws-codebuild";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as kms from "aws-cdk-lib/aws-kms";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as rds from "aws-cdk-lib/aws-rds";
import * as secrets from "aws-cdk-lib/aws-secretsmanager";
import * as cr from "aws-cdk-lib/custom-resources";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as deployment from "aws-cdk-lib/aws-s3-deployment";
import * as logs from "aws-cdk-lib/aws-logs";
import * as destinations from "aws-cdk-lib/aws-logs-destinations";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import { join } from "node:path";
const functions = () => lambda.Code.fromAsset(join(import.meta.dirname, "../dist/functions"));
const retainedBucket = (scope: Construct, id: string) =>
  new s3.Bucket(scope, id, {
    enforceSSL: true,
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.KMS_MANAGED,
    versioned: true,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });
function api(scope: Construct, id: string, fn: lambda.Function, origin: string, iamOnly = false) {
  const rest = new apigw.RestApi(scope, id, {
    deployOptions: { dataTraceEnabled: false, loggingLevel: apigw.MethodLoggingLevel.OFF },
    defaultCorsPreflightOptions: iamOnly
      ? undefined
      : {
          allowOrigins: [origin],
          allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
          allowHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
        },
  });
  rest.root.addProxy({
    defaultIntegration: new apigw.LambdaIntegration(fn),
    defaultMethodOptions: {
      authorizationType: iamOnly ? apigw.AuthorizationType.IAM : apigw.AuthorizationType.NONE,
    },
  });
  return rest;
}
export class ControlPlaneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const billingSecret = new cdk.CfnParameter(this, "BillingSecretArn", {
      description: "Secret JSON: stripeKey and webhookSecret",
      noEcho: true,
    });
    const price = new cdk.CfnParameter(this, "StripePriceId");
    const releases = new cdk.CfnParameter(this, "ReleaseCatalog", {
      default: "[]",
      description: "JSON array of version and manifestUrl release metadata",
    });
    const domainPrefix = new cdk.CfnParameter(this, "LoginDomainPrefix", { allowedPattern: "[a-z0-9-]+" });
    const web = retainedBucket(this, "PortalAssets");
    const headers = new cloudfront.ResponseHeadersPolicy(this, "PortalSecurityHeaders", {
      securityHeadersBehavior: {
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
        strictTransportSecurity: {
          accessControlMaxAge: cdk.Duration.days(365),
          includeSubdomains: true,
          override: true,
        },
        contentSecurityPolicy: {
          contentSecurityPolicy:
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https://*.amazonaws.com https://*.amazoncognito.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          override: true,
        },
      },
    });
    const distribution = new cloudfront.Distribution(this, "Portal", {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(web),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: headers,
      },
      defaultRootObject: "index.html",
      errorResponses: [{ httpStatus: 403, responseHttpStatus: 200, responsePagePath: "/index.html" }],
    });
    const origin = `https://${distribution.distributionDomainName}`;
    const users = new cognito.UserPool(this, "Identity", {
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { otp: true, sms: false },
      passwordPolicy: { minLength: 14 },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const client = users.addClient("PortalClient", {
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        callbackUrls: [`${origin}/`],
        logoutUrls: [`${origin}/`],
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
      },
      preventUserExistenceErrors: true,
    });
    const domain = users.addDomain("Login", { cognitoDomain: { domainPrefix: domainPrefix.valueAsString } });
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC },
        { name: "application", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        { name: "database", subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const db = new rds.DatabaseInstance(this, "Database", {
      vpc,
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      databaseName: "matano",
      credentials: rds.Credentials.fromGeneratedSecret("matano_admin"),
      allocatedStorage: 20,
      storageEncrypted: true,
      backupRetention: cdk.Duration.days(7),
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
    });
    const appSecret = new secrets.Secret(this, "ApplicationDatabaseCredentials", {
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: "matano_app" }),
        generateStringKey: "password",
        excludePunctuation: true,
        passwordLength: 40,
      },
    });
    const tokenKey = new kms.Key(this, "AccessTokenKey", {
      keySpec: kms.KeySpec.RSA_2048,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const fn = new lambda.Function(this, "ControlApi", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "lambda.handler",
      code: functions(),
      memorySize: 512,
      timeout: cdk.Duration.seconds(60),
      vpc,
      environment: {
        PLANE: "control",
        PORTAL_ORIGIN: origin,
        IDENTITY_ISSUER: users.userPoolProviderUrl,
        IDENTITY_AUDIENCE: client.userPoolClientId,
        PLATFORM_ISSUER: origin,
        PLATFORM_JWKS: `${origin}/.well-known/jwks.json`,
        TOKEN_KEY_ID: tokenKey.keyArn,
        CONTROL_SECRET_ARN: billingSecret.valueAsString,
        DATABASE_SECRET_ARN: appSecret.secretArn,
        DATABASE_HOST: db.dbInstanceEndpointAddress,
        STRIPE_PRICE_ID: price.valueAsString,
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
    });
    appSecret.grantRead(fn);
    secrets.Secret.fromSecretCompleteArn(this, "BillingSecret", billingSecret.valueAsString).grantRead(fn);
    tokenKey.grant(fn, "kms:Sign", "kms:GetPublicKey");
    db.connections.allowDefaultPortFrom(fn);
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: ["arn:aws:iam::*:role/MatanoVerification-*"],
      }),
    );
    const control = api(this, "ControlEndpoint", fn, origin);
    const workloads = api(this, "InstallationEndpoint", fn, origin, true);
    fn.addEnvironment("RELEASES_JSON", releases.valueAsString);
    fn.addEnvironment("WORKLOAD_API_ID", workloads.restApiId);
    new events.Rule(this, "BillingReconciliation", {
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new targets.LambdaFunction(fn)],
    });
    control
      .metricServerError()
      .createAlarm(this, "ControlApiFailures", {
        threshold: 5,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    // Cross-account caller also needs an identity policy; the handler binds its
    // authenticated userArn to the registered installation before accepting data.
    workloads.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()],
        actions: ["execute-api:Invoke"],
        resources: ["execute-api:/*/POST/v1/installation/report"],
        conditions: { ArnLike: { "aws:PrincipalArn": "arn:aws:iam::*:role/MatanoReporter-*" } },
      }),
    );
    const migration = new lambda.Function(this, "DatabaseMigration", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "db-migrate.handler",
      code: functions(),
      vpc,
      timeout: cdk.Duration.minutes(2),
      environment: {
        DATABASE_ADMIN_SECRET_ARN: db.secret!.secretArn,
        DATABASE_SECRET_ARN: appSecret.secretArn,
        DATABASE_HOST: db.dbInstanceEndpointAddress,
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
    });
    db.secret!.grantRead(migration);
    appSecret.grantRead(migration);
    db.connections.allowDefaultPortFrom(migration);
    const provider = new cr.Provider(this, "SchemaProvider", { onEventHandler: migration });
    new cdk.CustomResource(this, "Schema", {
      serviceToken: provider.serviceToken,
      properties: { Version: "001" },
    });
    const jwksUrl = `https://${control.restApiId}.execute-api.${this.region}.amazonaws.com/prod/.well-known/jwks.json`;
    fn.addEnvironment("PLATFORM_JWKS", jwksUrl);
    new deployment.BucketDeployment(this, "PublishPortal", {
      destinationBucket: web,
      sources: [
        deployment.Source.asset(join(import.meta.dirname, "../dist/ui")),
        deployment.Source.jsonData("config.json", {
          controlApi: control.url,
          cognitoDomain: domain.baseUrl(),
          clientId: client.userPoolClientId,
          redirectUri: `${origin}/`,
        }),
      ],
      distribution,
    });
    new cdk.CfnOutput(this, "PortalUrl", { value: origin });
    new cdk.CfnOutput(this, "InstallationReportUrl", { value: `${workloads.url}v1/installation/report` });
    new cdk.CfnOutput(this, "InstallationReportArn", {
      value: workloads.arnForExecuteApi("POST", "/v1/installation/report"),
    });
    new cdk.CfnOutput(this, "ControlApiRoleArn", { value: fn.role!.roleArn });
    new cdk.CfnOutput(this, "IdentityIssuer", { value: users.userPoolProviderUrl });
    new cdk.CfnOutput(this, "IdentityAudience", { value: client.userPoolClientId });
    new cdk.CfnOutput(this, "PlatformJwks", { value: jwksUrl });
  }
}

export class TenantManagementStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const param = (name: string, description: string) => new cdk.CfnParameter(this, name, { description });
    const tenant = param("TenantId", "Organization UUID");
    const installation = param("InstallationId", "Installation UUID");
    const challenge = param("EnrollmentChallenge", "One-time enrollment binding");
    const external = param("ExternalId", "Unique verification external ID");
    const controlRole = param("ControlApiRoleArn", "Exact SaaS control API role ARN");
    const report = param("InstallationReportUrl", "IAM-authenticated SaaS reporting URL");
    const reportArn = param("InstallationReportArn", "Exact execute-api invocation ARN");
    const controlRegion = param("ControlRegion", "SaaS AWS region");
    const issuer = param("PlatformIssuer", "SaaS portal HTTPS origin");
    const jwks = param("PlatformJwks", "SaaS public JWKS URL");
    const identityIssuer = param("IdentityIssuer", "Cognito issuer");
    const identityAudience = param("IdentityAudience", "Portal Cognito client ID");
    const runnerImage = new cdk.CfnParameter(this, "RunnerImage", {
      description: "Tenant-approved ECR image URI pinned with @sha256 digest",
      allowedPattern:
        "[0-9]{12}\\.dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com/[a-zA-Z0-9/_-]+@sha256:[a-f0-9]{64}",
    });
    const release = param("RunnerRelease", "Release packaged in the approved image");
    const lakeBucket = param("LakeBucketName", "Existing Matano lake bucket");
    const resultsBucket = param("ResultsBucketName", "Existing Matano query results bucket");
    const commonStack = param("CommonStackName", "Existing or planned Matano common stack name");
    const mainStack = param("MainStackName", "Existing or planned Matano main stack name");
    const projectLabel = new cdk.CfnParameter(this, "ProjectLabel", {
      default: "",
      description: "Existing Matano project_label, empty for an unlabeled installation",
    });
    const connectorArns = new cdk.CfnParameter(this, "ConnectorSecretArns", {
      type: "CommaDelimitedList",
      description: "Explicit tenant connector secret ARNs writable by the tenant API",
    });
    const batcherLogGroup = param(
      "BatcherLogGroupName",
      "Existing batcher CloudWatch log group; connect after pipeline deployment",
    );
    const table = new dynamodb.Table(this, "State", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const config = retainedBucket(this, "Configuration");
    const reporterRole = new iam.Role(this, "ReporterRole", {
      roleName: cdk.Fn.join("", ["MatanoReporter-", installation.valueAsString]),
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole"),
      ],
    });
    const environment = {
      STATE_TABLE: table.tableName,
      CONFIG_BUCKET: config.bucketName,
      TENANT_ID: tenant.valueAsString,
      INSTALLATION_ID: installation.valueAsString,
      TENANT_ACCOUNT: this.account,
      PORTAL_ORIGIN: issuer.valueAsString,
      PLATFORM_ISSUER: issuer.valueAsString,
      PLATFORM_JWKS: jwks.valueAsString,
      IDENTITY_ISSUER: identityIssuer.valueAsString,
      IDENTITY_AUDIENCE: identityAudience.valueAsString,
      INSTALLATION_REPORT_URL: report.valueAsString,
      CONTROL_REGION: controlRegion.valueAsString,
      RUNNER_RELEASE: release.valueAsString,
      COMMON_STACK_NAME: commonStack.valueAsString,
      MAIN_STACK_NAME: mainStack.valueAsString,
      PROJECT_LABEL: projectLabel.valueAsString,
    };
    const project = new codebuild.Project(this, "DeploymentRunner", {
      environment: { buildImage: codebuild.LinuxBuildImage.fromDockerRegistry(runnerImage.valueAsString) },
      timeout: cdk.Duration.minutes(90),
      buildSpec: codebuild.BuildSpec.fromObject({
        version: "0.2",
        phases: { build: { commands: ["node /opt/platform/runner.mjs"] } },
      }),
    });
    // Set the digest-pinned image through CloudFormation; no mutable image tags.
    const projectResource = project.node.defaultChild as codebuild.CfnProject;
    projectResource.environment = {
      type: "LINUX_CONTAINER",
      computeType: "BUILD_GENERAL1_SMALL",
      image: runnerImage.valueAsString,
      imagePullCredentialsType: "SERVICE_ROLE",
      environmentVariables: Object.entries({ ...environment, REPORTER_ROLE_ARN: reporterRole.roleArn }).map(
        ([name, value]) => ({ name, value, type: "PLAINTEXT" }),
      ),
    };
    projectResource.source = {
      type: "NO_SOURCE",
      buildSpec: JSON.stringify({
        version: "0.2",
        phases: { build: { commands: ["node /opt/platform/runner.mjs"] } },
      }),
    };
    table.grantReadWriteData(project);
    config.grantReadWrite(project);
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: [
          `arn:aws:iam::${this.account}:role/cdk-hnb659fds-deploy-role-${this.account}-${this.region}`,
          `arn:aws:iam::${this.account}:role/cdk-hnb659fds-file-publishing-role-${this.account}-${this.region}`,
        ],
      }),
    );
    const stackArns = [commonStack, mainStack].map(
      (p) => `arn:aws:cloudformation:${this.region}:${this.account}:stack/${p.valueAsString}/*`,
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "cloudformation:DescribeStacks",
          "cloudformation:DescribeChangeSet",
          "cloudformation:ExecuteChangeSet",
        ],
        resources: stackArns,
      }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["execute-api:Invoke"], resources: [reportArn.valueAsString] }),
    );
    reporterRole.assumeRolePolicy!.addStatements(
      new iam.PolicyStatement({
        principals: [new iam.ArnPrincipal(project.role!.roleArn)],
        actions: ["sts:AssumeRole"],
      }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["sts:AssumeRole"], resources: [reporterRole.roleArn] }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["ecr:GetAuthorizationToken"], resources: ["*"] }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"],
        resources: [`arn:aws:ecr:*:*:repository/*`],
      }),
    );
    const fn = new lambda.Function(this, "TenantApi", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "lambda.handler",
      code: functions(),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      environment: {
        ...environment,
        PLANE: "tenant",
        RUNNER_PROJECT: project.projectName,
        QUERY_WORKGROUP: cdk.Fn.join("", ["matano_portal_", installation.valueAsString]),
      },
    });
    table.grantReadWriteData(fn);
    config.grantPut(fn, "revisions/*");
    fn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["codebuild:StartBuild"], resources: [project.projectArn] }),
    );
    const wgArn = `arn:aws:athena:${this.region}:${this.account}:workgroup/matano_portal_${installation.valueAsString}`;
    const workgroup = new cdk.CfnResource(this, "QueryWorkgroup", {
      type: "AWS::Athena::WorkGroup",
      properties: {
        Name: cdk.Fn.join("", ["matano_portal_", installation.valueAsString]),
        WorkGroupConfiguration: {
          EnforceWorkGroupConfiguration: true,
          BytesScannedCutoffPerQuery: 1073741824,
          EngineVersion: { SelectedEngineVersion: "Athena engine version 3" },
          ResultConfiguration: {
            OutputLocation: cdk.Fn.join("", ["s3://", resultsBucket.valueAsString, "/portal/"]),
          },
        },
      },
    });
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "athena:StartQueryExecution",
          "athena:GetQueryExecution",
          "athena:GetQueryResults",
          "athena:StopQueryExecution",
        ],
        resources: [wgArn],
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["glue:GetDatabase", "glue:GetTable", "glue:GetPartitions"],
        resources: [
          `arn:aws:glue:${this.region}:${this.account}:catalog`,
          `arn:aws:glue:${this.region}:${this.account}:database/matano`,
          `arn:aws:glue:${this.region}:${this.account}:table/matano/*`,
        ],
      }),
    );
    s3.Bucket.fromBucketName(this, "ExistingLake", lakeBucket.valueAsString).grantRead(fn, "lake/*");
    s3.Bucket.fromBucketName(this, "ExistingResults", resultsBucket.valueAsString).grantReadWrite(
      fn,
      "portal/*",
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["secretsmanager:PutSecretValue"],
        resources: connectorArns.valueAsList,
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks"], resources: stackArns }),
    );
    const endpoint = api(this, "TenantEndpoint", fn, issuer.valueAsString);
    fn.node.addDependency(workgroup);
    const reporter = new lambda.Function(this, "Reporter", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "installation.handler",
      code: functions(),
      role: reporterRole,
      timeout: cdk.Duration.seconds(30),
      environment,
    });
    table.grantReadWriteData(reporter);
    reporter.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["execute-api:Invoke"], resources: [reportArn.valueAsString] }),
    );
    new events.Rule(this, "Heartbeat", {
      schedule: events.Schedule.rate(cdk.Duration.minutes(1)),
      targets: [new targets.LambdaFunction(reporter)],
    });
    reporter
      .metricErrors()
      .createAlarm(this, "ReporterFailures", {
        threshold: 3,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    const meter = new lambda.Function(this, "UsageMeter", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "meter.handler",
      code: functions(),
      environment: { STATE_TABLE: table.tableName },
      timeout: cdk.Duration.seconds(60),
    });
    table.grantReadWriteData(meter);
    const logGroup = logs.LogGroup.fromLogGroupName(
      this,
      "ExistingBatcherLogs",
      batcherLogGroup.valueAsString,
    );
    const subscription = new logs.SubscriptionFilter(this, "BatcherUsageSubscription", {
      logGroup,
      destination: new destinations.LambdaDestination(meter),
      filterPattern: logs.FilterPattern.allTerms("bytes_processed", "data_batcher"),
    });
    const attachMeter = new cdk.CfnCondition(this, "AttachUsageMeter", {
      expression: cdk.Fn.conditionNot(cdk.Fn.conditionEquals(batcherLogGroup.valueAsString, "DISABLED")),
    });
    (subscription.node.defaultChild as cdk.CfnResource).cfnOptions.condition = attachMeter;
    const verification = new iam.Role(this, "VerificationRole", {
      roleName: cdk.Fn.join("", ["MatanoVerification-", installation.valueAsString]),
      assumedBy: new iam.ArnPrincipal(controlRole.valueAsString).withConditions({
        StringEquals: { "sts:ExternalId": external.valueAsString },
      }),
    });
    verification.addToPolicy(
      new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks"], resources: [this.stackId] }),
    );
    new cdk.CfnOutput(this, "InstallationIdOutput", { value: installation.valueAsString }).overrideLogicalId(
      "InstallationId",
    );
    new cdk.CfnOutput(this, "EnrollmentChallengeOutput", {
      value: challenge.valueAsString,
    }).overrideLogicalId("EnrollmentChallenge");
    new cdk.CfnOutput(this, "TenantApiEndpoint", { value: endpoint.url });
    new cdk.CfnOutput(this, "RunnerPrincipalArn", { value: reporterRole.roleArn });
    new cdk.CfnOutput(this, "VerificationRoleArn", { value: verification.roleArn });
    new cdk.CfnOutput(this, "StateTable", { value: table.tableName });
  }
}
