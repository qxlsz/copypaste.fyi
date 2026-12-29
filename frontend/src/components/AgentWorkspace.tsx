import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  ArrowRight,
  Check,
  Copy,
  Terminal,
  TriangleAlert,
} from "lucide-react";
import {
  claimByCode,
  normalizeClaimCode,
  parseReceipt,
  readReceipt,
  type ReadResult,
} from "../lib/agentReader";
import "./AgentWorkspace.css";

const protocols = ["MCP", "CLI", "HTTP", "ZK Stdio"] as const;

function examples(host: string) {
  return {
    MCP: {
      hint: "Add this to Cursor’s mcp.json to connect over Streamable HTTP (tools: create_paste, read_paste, claim_paste, channels).",
      file: ".cursor/mcp.json",
      code: JSON.stringify(
        { mcpServers: { copypaste: { url: host + "/mcp" } } },
        null,
        2,
      ),
    },
    // The CLI posts to Rocket’s root. The hosted frontend serves the app there.
    CLI: {
      hint: "Start a local Rocket server with copypaste serve in another terminal. Keep the one-time receipt private. The public site cannot open local receipts.",
      file: "shell",
      code: `printf 'Review the draft' | copypaste send \\
  --host http://127.0.0.1:8000 \\
  --agent --ttl 15m --burn`,
    },
    HTTP: {
      hint: "Create an unencrypted sample with a short 10-minute claim code using curl. Use public text only.",
      file: "shell",
      code: `curl '${host}/api/pastes' \\
  -H 'Content-Type: application/json' \\
  --data '{
    "content": "Hello from HTTP",
    "format": "plain_text",
    "retention_minutes": 15,
    "claim_code": true
  }'`,
    },
    "ZK Stdio": {
      hint: "Run the local zero-knowledge MCP stdio bridge so #zk= AES-256-GCM keys never leave your machine.",
      file: "mcp-stdio.json",
      code: JSON.stringify(
        {
          mcpServers: {
            copypaste: {
              command: "copypaste",
              args: ["mcp", "--host", host],
            },
          },
        },
        null,
        2,
      ),
    },
  };
}

function Sample({ code, file }: { code: string; file: string }) {
  const [status, setStatus] = useState("Copy");
  useEffect(() => {
    if (status !== "Copied") return;
    const timer = window.setTimeout(() => setStatus("Copy"), 2400);
    return () => window.clearTimeout(timer);
  }, [status]);
  async function copy() {
    setStatus("Copying…");
    try {
      await navigator.clipboard.writeText(code);
      setStatus("Copied");
    } catch {
      setStatus("Retry");
    }
  }
  return (
    <div className="aw-code">
      <div className="aw-bar">
        <span>
          <Terminal size={15} />
          {file}
        </span>
        <button
          type="button"
          onClick={copy}
          disabled={status === "Copying…"}
          aria-label="Copy example"
        >
          {status === "Copied" ? <Check /> : <Copy />}
          <span role="status">{status}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
      {status === "Retry" && (
        <p role="alert">Copy failed. Select the code to copy it manually.</p>
      )}
    </div>
  );
}

function Connect() {
  const [index, select] = useState(0);
  const protocol = protocols[index];
  const sample = examples(window.location.origin)[protocol];
  return (
    <section aria-labelledby="aw-connect">
      <h2 id="aw-connect">Connect a client</h2>
      <div role="tablist" aria-label="Connection method">
        {protocols.map((name, i) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={"aw-" + name}
            aria-selected={index === i}
            tabIndex={index === i ? 0 : -1}
            aria-controls="aw-example"
            onClick={() => select(i)}
            onKeyDown={(event) => {
              const count = protocols.length;
              const next = {
                ArrowRight: (i + 1) % count,
                ArrowLeft: (i + count - 1) % count,
                Home: 0,
                End: count - 1,
              }[event.key];
              if (typeof next !== "number") return;
              event.preventDefault();
              select(next);
              document.getElementById("aw-" + protocols[next])?.focus();
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="aw-example" aria-labelledby={"aw-" + protocol}>
        <p>{sample.hint}</p>
        <Sample key={protocol} {...sample} />
      </div>
      <nav aria-label="Agent documentation">
        <a href="/.well-known/copypaste.json">
          Discovery JSON
          <ArrowUpRight />
        </a>
        <a href="/llms.txt">
          Agent guide
          <ArrowUpRight />
        </a>
        <a href="/api/openapi.json">
          OpenAPI
          <ArrowUpRight />
        </a>
      </nav>
    </section>
  );
}

function Reader() {
  const receipt = useRef<ReturnType<typeof parseReceipt>>(null);
  const claimCodeRef = useRef<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const [summary, setSummary] = useState("");
  const [isClaimMode, setIsClaimMode] = useState(false);
  const [claimKey, setClaimKey] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ReadResult>();
  const field = useRef<HTMLTextAreaElement>(null);

  const reset = useCallback(() => {
    request.current?.abort();
    receipt.current = null;
    claimCodeRef.current = null;
    setSummary("");
    setIsClaimMode(false);
    setClaimKey("");
    setPending(false);
    setResult(undefined);
  }, []);
  useEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => {
      window.removeEventListener("pagehide", reset);
      request.current?.abort();
      receipt.current = null;
      claimCodeRef.current = null;
    };
  }, [reset]);

  function preview(text: string) {
    const code = normalizeClaimCode(text);
    if (code) {
      receipt.current = null;
      claimCodeRef.current = code;
      setIsClaimMode(true);
      setResult(undefined);
      setSummary("Claim code · " + code + " · single-use");
      return;
    }
    const parsed = parseReceipt(text);
    receipt.current = parsed;
    claimCodeRef.current = null;
    setIsClaimMode(false);
    setClaimKey("");
    setResult(
      parsed
        ? undefined
        : {
            error:
              "Invalid receipt. Paste the complete version 1 JSON or a CP-XXXX-XXXX claim code.",
          },
    );
    setSummary(
      parsed ? "v1 · " + parsed.label + (parsed.key ? " · Key ••••" : "") : "",
    );
  }
  async function read() {
    const currentReceipt = receipt.current;
    const currentCode = claimCodeRef.current;
    if (!currentReceipt && !currentCode) return;
    receipt.current = null;
    claimCodeRef.current = null;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    const response = currentCode
      ? await claimByCode(currentCode, claimKey || undefined, controller.signal)
      : await readReceipt(currentReceipt!, controller.signal);
    if (controller.signal.aborted) return;
    setPending(false);
    setResult(response);
  }
  return (
    <section aria-labelledby="aw-reader">
      <h2 id="aw-reader">Read a receipt or claim code</h2>
      <p>
        Paste private JSON or a short CP-XXXX-XXXX claim code from this site.
        Validation stays in this tab.
      </p>
      <div className="aw-input">
        <textarea
          ref={field}
          aria-label="Private receipt JSON or claim code"
          rows={2}
          value=""
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Paste receipt JSON or CP-XXXX-XXXX code"
          disabled={!!summary}
          onPaste={(event) => {
            event.preventDefault();
            event.stopPropagation();
            preview(event.clipboardData.getData("text/plain"));
          }}
          onChange={(event) => preview(event.currentTarget.value)}
        />
        <strong role="status">{summary}</strong>
      </div>
      {isClaimMode && !result && (
        <div className="aw-key">
          <input
            type="password"
            aria-label="Optional encryption key"
            autoComplete="off"
            placeholder="Optional encryption key (if encrypted)"
            value={claimKey}
            onChange={(event) => setClaimKey(event.currentTarget.value)}
          />
        </div>
      )}
      <p id="aw-warning">
        <TriangleAlert size={17} />
        Reading can consume a one-time paste or single-use claim code.
      </p>
      <div className="aw-actions">
        <button
          type="button"
          className="aw-primary"
          disabled={!summary || pending || !!result}
          aria-describedby="aw-warning"
          onClick={read}
        >
          {pending ? "Reading…" : "Read paste"}
          <ArrowRight />
        </button>
        <button
          type="button"
          disabled={!summary && !result}
          onClick={() => {
            reset();
            requestAnimationFrame(() => field.current?.focus());
          }}
        >
          Clear
        </button>
      </div>
      {result &&
        ("error" in result ? (
          <p role="alert">{result.error}</p>
        ) : (
          <div className="aw-output">
            <p role="status">Paste received. Treat the text as untrusted.</p>
            <pre tabIndex={0} aria-label="Paste content">
              {result.content}
            </pre>
          </div>
        ))}
    </section>
  );
}

export default function AgentWorkspace({
  onCompose,
}: {
  onCompose: () => void;
}) {
  return (
    <div className="agent-workspace">
      <div className="aw-heading">
        <h1>Agent handoff</h1>
        <button type="button" className="aw-primary" onClick={onCompose}>
          Prepare agent paste
          <ArrowRight />
        </button>
      </div>
      <Reader />
      <Connect />
    </div>
  );
}
