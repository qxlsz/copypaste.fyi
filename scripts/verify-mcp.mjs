// See docs/connectors.md. Only run a disposable, loopback, in-memory server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function verify(locked) {
  const host = "127.0.0.1";
  const listener = createServer().listen(0, host);
  await once(listener, "listening");
  const port = String(listener.address().port);
  listener.close();
  await once(listener, "close");
  const url = new URL(`http://${host}:${port}/mcp`);
  const token = randomBytes(32).toString("base64url");
  const child = spawn(resolve(process.env.COPYPASTE_BIN || "target/debug/copypaste"),
    ["serve", "--config", "/dev/null"], {
      env: {
        PATH: process.env.PATH, ROCKET_ADDRESS: host, ROCKET_PORT: port,
        COPYPASTE_FORCE_MEMORY: "true", COPYPASTE_REQUIRE_WRITE_AUTH: String(locked),
        COPYPASTE_AUTH_TOKEN: token, COPYPASTE_ALLOWED_ORIGINS: url.origin,
      },
      stdio: "ignore",
    });
  await once(child, "spawn");
  const client = new Client({ name: "local-check", version: "1" });
  const errors = [];
  client.onerror = error => errors.push(error.message);
  try {
    for (let attempt = 0; ; attempt++) {
      assert(child.exitCode === null && attempt < 100, "Local server failed to start");
      if (await fetch(url, { redirect: "error" }).then(r => r.ok, () => false)) break;
      await delay(50);
    }
    const header = "X-CopyPaste-Write-Token";
    const headers = locked ? { [header]: token, Origin: url.origin } : {};
    const post = extra => fetch(url, {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json", ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/call",
        params: { name: "create_paste", arguments: { content: "synthetic" } } }),
    });
    if (locked) {
      assert.equal((await post({})).status, 401);
      assert.equal((await post({ [header]: "wrong" })).status, 401);
    }
    assert.equal((await post({ ...headers, Origin: "https://invalid.example" })).status, 403);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers, redirect: "error" },
    });
    await client.connect(transport);
    assert.equal(client.getServerVersion().name, "copypaste");
    await client.ping();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), ["create_paste", "read_paste", "mint_alias", "health"]);
    assert(tools.every(t => t.inputSchema.additionalProperties === false));
    assert(tools.every(t => t.outputSchema.type === "object"));
    const { resources } = await client.listResources();
    const resource = await client.readResource({ uri: resources[0].uri });
    assert.equal(JSON.parse(resource.contents[0].text).copypaste, 1);
    assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, []);
    assert.equal((await client.listPrompts()).prompts.length, 2);
    await client.getPrompt({ name: "read_paste", arguments: { id: "example" } });
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    assert.equal((await call("health")).structuredContent.status, "ok");
    const plain = await call("create_paste", { content: "plain", short: true });
    assert.deepEqual(JSON.parse(plain.content[0].text), plain.structuredContent);
    assert.match(plain.structuredContent.shortUrl, /^\/p\//);
    const alias = await call("mint_alias", { id: plain.structuredContent.id });
    const read = await call("read_paste", { id: alias.structuredContent.id });
    assert.equal(read.structuredContent.content, "plain");
    assert.equal(read.content[0].text, "plain");

    const key = randomBytes(32).toString("base64url");
    const created = await call("create_paste", { content: "private", key, burn: true });
    assert(!JSON.stringify(created).includes(key));
    const { id, encrypted } = created.structuredContent;
    assert(encrypted);
    assert((await call("read_paste", { id })).isError);
    assert((await call("read_paste", { id, key: "wrong" })).isError);
    const consumed = await call("read_paste", { id, key });
    assert.equal(consumed.structuredContent.content, "private");
    assert.equal(consumed.content[0].text, "private");
    assert((await call("read_paste", { id, key })).isError);
    assert.deepEqual(errors, []);
    console.log(locked ? "Locked MCP passed" : "Anonymous MCP passed");
  } finally {
    child.kill();
    await client.close();
  }
}

await verify(false);
await verify(true);
