import type { components } from "../src/api-types.js";
export type Organization = components["schemas"]["Organization"];
export type Installation = components["schemas"]["Installation"];
export type AccessToken = components["schemas"]["AccessToken"];
export async function jsonRequest<T>(
  url: string,
  method: string,
  body: unknown,
  token: string | undefined,
): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
      "idempotency-key": crypto.randomUUID(),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? "Request failed");
  return value as T;
}
