import { App } from "aws-cdk-lib";
import { ControlPlaneStack, TenantManagementStack } from "./stacks.js";
const app = new App();
const plane = app.node.tryGetContext("plane") ?? "control";
if (plane === "control") new ControlPlaneStack(app, "MatanoControlPlane");
else if (plane === "tenant")
  new TenantManagementStack(app, "MatanoBootstrap", {
    stackName: app.node.tryGetContext("stackName") ?? "MatanoBootstrap-tenant",
  });
else throw new Error("plane must be control or tenant");
