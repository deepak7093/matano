import { createApp } from "./factory.js";
const app = await createApp();
await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 3000) });
