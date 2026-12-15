import { Elysia } from "elysia";

const port = Number(process.env.PORT ?? 8000);
const hostname = process.env.HOST ?? "0.0.0.0";

const app = new Elysia()
  .get("/", () => "Hello Elysia")
  .get("/health", () => ({ status: "ok" }))
  .listen({ port, hostname });

console.log(
  `🦊 Elysia is running at ${app.server?.hostname}:${app.server?.port} Meow`
);
