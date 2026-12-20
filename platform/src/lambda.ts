import awsLambdaFastify from "@fastify/aws-lambda";
import { createApp } from "./factory.js";
import { reconcileBilling } from "./reconcile.js";
const proxy = awsLambdaFastify(await createApp(), { decorateRequest: true });
export const handler: typeof proxy = async (event, context) => {
  if (process.env.PLANE === "control" && (event as unknown as { source: string }).source === "aws.events") {
    await reconcileBilling();
    return { statusCode: 200, body: "ok", headers: {} };
  }
  return proxy(event, context);
};
