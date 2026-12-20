import { gunzipSync } from "node:zlib";
import type { CloudWatchLogsEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  TransactWriteCommand,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { required } from "./factory.js";
// Tenant-local log subscription: parse only the batcher's numeric byte counter.
// CloudWatch/SQS replays are deduplicated here; the counter remains observational.
export async function handler(event: CloudWatchLogsEvent) {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const TableName = required("STATE_TABLE");
  const decoded = JSON.parse(gunzipSync(Buffer.from(event.awslogs.data, "base64")).toString("utf8")) as {
    messageType: string;
    logEvents: { id: string; timestamp: number; message: string }[];
  };
  if (decoded.messageType !== "DATA_MESSAGE") return;
  const hours = new Set<string>();
  for (const row of decoded.logEvents) {
    const start = row.message.indexOf("{");
    if (start < 0) continue;
    let message: { service?: string; bytes_processed?: number };
    try {
      message = JSON.parse(row.message.slice(start));
    } catch {
      continue;
    }
    if (
      message.service !== "data_batcher" ||
      !Number.isSafeInteger(message.bytes_processed) ||
      message.bytes_processed! < 0
    )
      continue;
    const hour = new Date(Math.floor(row.timestamp / 3600000) * 3600000).toISOString();
    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName,
                Item: { pk: "meter_event", sk: row.id, data: { hour } },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Update: {
                TableName,
                Key: { pk: "meter_hour", sk: hour },
                UpdateExpression: "ADD #bytes :bytes",
                ExpressionAttributeNames: { "#bytes": "bytes" },
                ExpressionAttributeValues: { ":bytes": message.bytes_processed },
              },
            },
          ],
        }),
      );
    } catch (e) {
      const reasons = (e as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
      if (
        (e as Error).name !== "TransactionCanceledException" ||
        reasons?.[0]?.Code !== "ConditionalCheckFailed" ||
        reasons.slice(1).some((r) => r.Code && r.Code !== "None")
      )
        throw e;
    }
    hours.add(hour);
  }
  for (const hour of hours) {
    const r = await db.send(
      new GetCommand({ TableName, Key: { pk: "meter_hour", sk: hour }, ConsistentRead: true }),
    );
    const bytes = r.Item?.bytes ?? 0;
    try {
      await db.send(
        new UpdateCommand({
          TableName,
          Key: { pk: "usage_pending", sk: hour },
          UpdateExpression: "SET #data = :data",
          ConditionExpression: "attribute_not_exists(pk) OR #data.#bytes <= :bytes",
          ExpressionAttributeNames: { "#data": "data", "#bytes": "acceptedSourceBytes" },
          ExpressionAttributeValues: { ":data": { hour, acceptedSourceBytes: bytes }, ":bytes": bytes },
        }),
      );
    } catch (e) {
      if ((e as Error).name !== "ConditionalCheckFailedException") throw e;
    }
  }
}
