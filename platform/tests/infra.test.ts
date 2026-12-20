import { test } from "node:test";
import assert from "node:assert/strict";
import { App } from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import { ControlPlaneStack, TenantManagementStack } from "../infra/stacks.js";
test("control plane has MFA, retained encrypted database, and IAM-only workload ingress", () => {
  const app = new App();
  const stack = new ControlPlaneStack(app, "Control", {
    env: { account: "111111111111", region: "us-east-1" },
  });
  const t = Template.fromStack(stack);
  t.hasResourceProperties("AWS::Cognito::UserPool", { MfaConfiguration: "ON" });
  t.hasResourceProperties("AWS::RDS::DBInstance", { StorageEncrypted: true, DeletionProtection: true });
  t.hasResourceProperties("AWS::ApiGateway::Method", { AuthorizationType: "AWS_IAM" });
  const json = JSON.stringify(t.toJSON());
  assert.equal(json.includes("s3:GetObject"), true); // portal publisher only
  // The control API must not receive tenant lake, query or connector-secret access.
  for (const resource of Object.values(t.findResources("AWS::IAM::Policy")) as {
    Properties: { PolicyDocument: { Statement: { Action: string | string[] }[] } };
  }[]) {
    const statements = resource.Properties.PolicyDocument.Statement;
    for (const s of statements) assert.equal(JSON.stringify(s.Action).includes("athena:"), false);
  }
  app.synth();
});
test("tenant API and processing resources remain in tenant account", () => {
  const app = new App();
  const stack = new TenantManagementStack(app, "Tenant", {
    env: { account: "222222222222", region: "us-east-1" },
  });
  const t = Template.fromStack(stack);
  t.hasResourceProperties("AWS::Athena::WorkGroup", {
    WorkGroupConfiguration: Match.objectLike({
      EnforceWorkGroupConfiguration: true,
      BytesScannedCutoffPerQuery: 1073741824,
    }),
  });
  t.hasResourceProperties("AWS::DynamoDB::Table", {
    SSESpecification: { SSEEnabled: true },
    PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
  });
  t.hasResourceProperties("AWS::CodeBuild::Project", {
    Source: { Type: "NO_SOURCE", BuildSpec: Match.anyValue() },
  });
  t.resourceCountIs("AWS::RDS::DBInstance", 0);
  app.synth();
});
