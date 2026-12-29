// See docs/connectors.md. Only run a disposable, loopback, in-memory server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, webcrypto } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function b64urlDecode(s) {
  return Buffer.from(s, "base64url");
}

async function verify(locked) {
  const host = "127.0.0.1";
  const listener = createServer().listen(0, host);
  await once(listener, "listening");
  const port = String(listener.address().port);
  listener.close();
  await once(listener, "close");
  const baseUrl = `http://${host}:${port}`;
  const url = new URL(`${baseUrl}/mcp`);
  const token = randomBytes(32).toString("base64url");
  const binPath = resolve(process.env.COPYPASTE_BIN || "target/debug/copypaste");
  const child = spawn(binPath, ["serve", "--config", "/dev/null"], {
    env: {
      PATH: process.env.PATH,
      ROCKET_ADDRESS: host,
      ROCKET_PORT: port,
      COPYPASTE_FORCE_MEMORY: "true",
      COPYPASTE_REQUIRE_WRITE_AUTH: String(locked),
      COPYPASTE_AUTH_TOKEN: token,
      COPYPASTE_ALLOWED_ORIGINS: url.origin,
    },
    stdio: "ignore",
  });
  await once(child, "spawn");
  const client = new Client({ name: "local-check", version: "1" });
  const errors = [];
  client.onerror = (error) => errors.push(error.message);
  try {
    for (let attempt = 0; ; attempt++) {
      assert(child.exitCode === null && attempt < 100, "Local server failed to start");
      if (await fetch(url, { redirect: "error" }).then((r) => r.ok, () => false)) break;
      await delay(50);
    }
    const header = "X-CopyPaste-Write-Token";
    const headers = locked ? { [header]: token, Origin: url.origin } : {};
    const post = (extra) =>
      fetch(url, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", ...extra },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "tools/call",
          params: { name: "create_paste", arguments: { content: "synthetic" } },
        }),
      });
    if (locked) {
      assert.equal((await post({})).status, 401);
      assert.equal((await post({ [header]: "wrong" })).status, 401);
      // Locked GET /mcp SSE rejects unauthenticated
      const sseUnauth = await fetch(url, {
        headers: { Accept: "text/event-stream", Origin: url.origin },
        redirect: "error",
      });
      assert.equal(sseUnauth.status, 401);
      await sseUnauth.body?.cancel();
    }
    assert.equal((await post({ ...headers, Origin: "https://invalid.example" })).status, 403);

    // Verify GET /mcp SSE opens cleanly when authorized and rejects bad origin
    const sseAbort = new AbortController();
    const sseRes = await fetch(url, {
      headers: { ...headers, Accept: "text/event-stream" },
      redirect: "error",
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert(sseRes.headers.get("content-type")?.includes("text/event-stream"));
    const sseReader = sseRes.body.getReader();
    const firstChunk = await sseReader.read();
    assert(new TextDecoder().decode(firstChunk.value).includes("copypaste-mcp-ready"));
    sseAbort.abort();

    // Connect official MCP TypeScript SDK StreamableHTTPClientTransport
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers, redirect: "error" },
    });
    await client.connect(transport);
    assert.equal(client.getServerVersion().name, "copypaste");
    await client.ping();

    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        "create_paste",
        "read_paste",
        "claim_paste",
        "mint_alias",
        "create_channel",
        "post_channel",
        "read_channel",
        "health",
      ],
    );
    assert(tools.every((t) => t.inputSchema.additionalProperties === false));
    assert(tools.every((t) => t.outputSchema.type === "object"));

    const { resources } = await client.listResources();
    const resource = await client.readResource({ uri: resources[0].uri });
    assert.equal(JSON.parse(resource.contents[0].text).copypaste, 1);
    const { resourceTemplates } = await client.listResourceTemplates();
    assert.equal(resourceTemplates.length, 2);
    assert.equal((await client.listPrompts()).prompts.length, 3);
    await client.getPrompt({ name: "read_paste", arguments: { id: "example" } });

    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    assert.equal((await call("health")).structuredContent.status, "ok");

    // Standard paste + short alias
    const plain = await call("create_paste", { content: "plain", short: true });
    assert.deepEqual(JSON.parse(plain.content[0].text), plain.structuredContent);
    assert.match(plain.structuredContent.shortUrl, /^\/p\//);
    const alias = await call("mint_alias", { id: plain.structuredContent.id });
    const read = await call("read_paste", { id: alias.structuredContent.id });
    assert.equal(read.structuredContent.content, "plain");
    assert.equal(read.content[0].text, "plain");

    // Encrypted burn paste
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

    // Typed multi-file bundle + claim code + MCP resource read
    const bundleCreated = await call("create_paste", {
      claim_code: true,
      files: [
        { path: "src/index.ts", language: "typescript", content: "export const v = 42;\n" },
        { path: "README.md", language: "markdown", content: "# Bundle\n" },
      ],
    });
    assert.equal(
      bundleCreated.structuredContent.contentType,
      "application/vnd.copypaste.bundle+json",
    );
    const claimCode = bundleCreated.structuredContent.claimCode;
    assert.match(claimCode, /^CP-[0-9A-Z]{4}-[0-9A-Z]{4}$/);

    // Read bundle via MCP resources/read (exposes bundle + individual files)
    const bundleRes = await client.readResource({
      uri: `copypaste://paste/${bundleCreated.structuredContent.id}`,
    });
    assert.equal(bundleRes.contents.length, 3);
    assert.equal(bundleRes.contents[1].text, "export const v = 42;\n");

    // Redeem claim code once, then confirm single-use burn
    const claimed = await call("claim_paste", { code: claimCode });
    assert.equal(claimed.structuredContent.bundle.files.length, 2);
    assert.equal(claimed.structuredContent.bundle.files[0].path, "src/index.ts");
    assert((await call("claim_paste", { code: claimCode })).isError);

    // Dead-drop channel create, auth isolation, post, and read
    const ch = await call("create_channel", { label: "sdk-test" });
    const { channelId, readToken, writeToken } = ch.structuredContent;
    assert((await call("post_channel", { channel_id: channelId, write_token: readToken, content: "no" })).isError);
    const posted = await call("post_channel", {
      channel_id: channelId,
      write_token: writeToken,
      content: "hello channel",
      burn: true,
    });
    assert.equal(posted.structuredContent.seq, 1);
    assert((await call("read_channel", { channel_id: channelId, read_token: writeToken })).isError);
    const drained = await call("read_channel", { channel_id: channelId, read_token: readToken });
    assert.equal(drained.structuredContent.messages.length, 1);
    assert.equal(drained.structuredContent.messages[0].content, "hello channel");
    const afterBurn = await call("read_channel", { channel_id: channelId, read_token: readToken });
    assert.equal(afterBurn.structuredContent.messages.length, 0);

    // Scoped ephemeral token test on locked server
    if (locked) {
      const tokRes = await fetch(`${baseUrl}/api/tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ scopes: ["read"], ttl_seconds: 300, label: "sdk-read" }),
      });
      assert.equal(tokRes.status, 200);
      const { id: tokId, token: scopedTok } = await tokRes.json();
      assert(scopedTok.startsWith("cpt_"));
      const deniedWrite = await fetch(`${baseUrl}/api/pastes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${scopedTok}` },
        body: JSON.stringify({ content: "should fail" }),
      });
      assert.equal(deniedWrite.status, 403);
      const rev = await fetch(`${baseUrl}/api/tokens/${tokId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(rev.status, 200);
    }

    // Verify local zero-knowledge MCP stdio bridge + bidirectional WebCrypto ZkEnvelopeV1 interop!
    const stdioEnv = { PATH: process.env.PATH };
    if (locked) stdioEnv.COPYPASTE_AUTH_TOKEN = token;
    const stdioTransport = new StdioClientTransport({
      command: binPath,
      args: ["mcp", "--host", baseUrl],
      env: stdioEnv,
    });
    const stdioClient = new Client({ name: "zk-stdio-check", version: "1" });
    await stdioClient.connect(stdioTransport);
    try {
      const aad = new TextEncoder().encode("copypaste-zk|v1|AES-256-GCM|fragment");
      const zkRes = await stdioClient.callTool({
        name: "create_zk_paste",
        arguments: {
          content: "True zero-knowledge WebCrypto payload",
          content_type: "text/plain",
          claim_code: true,
        },
      });
      const zk = zkRes.structuredContent;
      assert.equal(zk.zeroKnowledge, true);
      assert(zk.url.includes("#zk=v1."));

      // 1) Rust -> WebCrypto: fetch raw paste from server, verify server marked zeroKnowledge: true,
      //    verify opaque ZkEnvelopeV1, and decrypt via standard WebCrypto with canonical AAD!
      const rawPaste = await fetch(`${baseUrl}/api/pastes/${zk.id}`).then((r) => r.json());
      assert.equal(rawPaste.zeroKnowledge, true);
      assert(!rawPaste.content.includes("True zero-knowledge"));
      assert(!rawPaste.content.includes(zk.key));
      const envelope = JSON.parse(rawPaste.content);
      assert.equal(envelope.v, 1);
      assert.equal(envelope.alg, "AES-256-GCM");
      assert.equal(envelope.mode, "fragment");

      const cryptoKey = await webcrypto.subtle.importKey(
        "raw",
        b64urlDecode(zk.key),
        { name: "AES-GCM" },
        false,
        ["decrypt"],
      );
      const ptBuf = await webcrypto.subtle.decrypt(
        { name: "AES-GCM", iv: b64urlDecode(envelope.iv), additionalData: aad, tagLength: 128 },
        cryptoKey,
        b64urlDecode(envelope.ct),
      );
      const decryptedPayload = JSON.parse(new TextDecoder().decode(ptBuf));
      assert.equal(decryptedPayload.text, "True zero-knowledge WebCrypto payload");
      assert.equal(decryptedPayload.format, "plain_text");
      assert.equal(decryptedPayload.content_type, "text/plain");

      // Also verify read_zk_paste via stdio bridge (including composable &L=1-2 anchor)
      const zkRead = await stdioClient.callTool({
        name: "read_zk_paste",
        arguments: { url: `${zk.url}&L=1-2` },
      });
      assert.equal(
        zkRead.structuredContent.content,
        "True zero-knowledge WebCrypto payload",
      );

      // 2) WebCrypto (browser zk.ts format) -> Rust copypaste mcp (read_zk_paste):
      const b64urlEncode = (bytes) =>
        Buffer.from(bytes)
          .toString("base64")
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/u, "");
      const browserKeyBytes = webcrypto.getRandomValues(new Uint8Array(32));
      const browserIvBytes = webcrypto.getRandomValues(new Uint8Array(12));
      const browserKey = await webcrypto.subtle.importKey(
        "raw",
        browserKeyBytes,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt"],
      );
      const browserInner = JSON.stringify({
        text: "Browser WebCrypto -> Rust MCP bridge interop",
        format: "rust",
        content_type: "text/plain",
      });
      const browserCt = await webcrypto.subtle.encrypt(
        { name: "AES-GCM", iv: browserIvBytes, additionalData: aad, tagLength: 128 },
        browserKey,
        new TextEncoder().encode(browserInner),
      );
      const browserEnvelope = JSON.stringify({
        v: 1,
        alg: "AES-256-GCM",
        mode: "fragment",
        iv: b64urlEncode(browserIvBytes),
        ct: b64urlEncode(new Uint8Array(browserCt)),
      });
      const createHeaders = { "Content-Type": "application/json" };
      if (locked) createHeaders["X-CopyPaste-Write-Token"] = token;
      const browserCreated = await fetch(`${baseUrl}/api/pastes`, {
        method: "POST",
        headers: createHeaders,
        body: JSON.stringify({
          content: browserEnvelope,
          format: "plain_text",
          zero_knowledge: true,
        }),
      }).then((r) => {
        assert.equal(r.status, 200);
        return r.json();
      });
      assert.equal(browserCreated.zeroKnowledge, true);
      const browserKeyStr = b64urlEncode(browserKeyBytes);
      const bridgeDecrypted = await stdioClient.callTool({
        name: "read_zk_paste",
        arguments: { url: `${baseUrl}${browserCreated.shareableUrl}#zk=v1.${browserKeyStr}&L=1` },
      });
      assert.equal(
        bridgeDecrypted.structuredContent.content,
        "Browser WebCrypto -> Rust MCP bridge interop",
      );
    } finally {
      await stdioClient.close();
    }

    assert.deepEqual(errors, []);
    console.log(locked ? "Locked MCP + ZK Stdio passed" : "Anonymous MCP + ZK Stdio passed");
  } finally {
    child.kill();
    await client.close();
  }
}

await verify(false);
await verify(true);
