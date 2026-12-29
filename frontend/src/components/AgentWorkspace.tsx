import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  ArrowRight,
  Braces,
  Cable,
  Check,
  Copy,
  KeyRound,
  LockKeyhole,
  Terminal,
  TriangleAlert,
} from "lucide-react";
import { parseReceipt, readReceipt, type ReadResult } from "../lib/agentReader";
import "./AgentWorkspace.css";

const protocols = ["MCP", "CLI", "HTTP"] as const;

function examples(host: string) {
  return {
    MCP: {
      hint: "Add this to Cursor’s mcp.json to connect over Streamable HTTP.",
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
      hint: "Create an unencrypted sample with curl. Use public text only.",
      file: "shell",
      code: `curl '${host}/api/pastes' \\
  -H 'Content-Type: application/json' \\
  --data '{
    "content": "Hello from HTTP",
    "format": "plain_text",
    "retention_minutes": 15
  }'`,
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
      <h2 id="aw-connect">
        <Cable />
        Connect a client
      </h2>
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
              const next = {
                ArrowRight: (i + 1) % 3,
                ArrowLeft: (i + 2) % 3,
                Home: 0,
                End: 2,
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
  const request = useRef<AbortController | null>(null);
  const [summary, setSummary] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ReadResult>();
  const field = useRef<HTMLTextAreaElement>(null);

  const reset = useCallback(() => {
    request.current?.abort();
    receipt.current = null;
    setSummary("");
    setPending(false);
    setResult(undefined);
  }, []);
  useEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => {
      window.removeEventListener("pagehide", reset);
      request.current?.abort();
      receipt.current = null;
    };
  }, [reset]);

  function preview(text: string) {
    const parsed = parseReceipt(text);
    receipt.current = parsed;
    setResult(
      parsed
        ? undefined
        : {
            error:
              "Invalid receipt. Paste the complete version 1 JSON from this site.",
          },
    );
    setSummary(
      parsed ? "v1 · " + parsed.label + (parsed.key ? " · Key ••••" : "") : "",
    );
  }
  async function read() {
    const current = receipt.current;
    if (!current) return;
    receipt.current = null;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    const response = await readReceipt(current, controller.signal);
    if (controller.signal.aborted) return;
    setPending(false);
    setResult(response);
  }
  return (
    <section aria-labelledby="aw-reader">
      <h2 id="aw-reader">
        <KeyRound />
        Read a receipt
      </h2>
      <p>
        Paste private JSON from this site’s composer or CLI. Validation stays in
        this tab.
      </p>
      <div className="aw-input">
        <Braces size={22} />
        <textarea
          ref={field}
          aria-label="Private receipt JSON"
          rows={2}
          value=""
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Paste receipt JSON here"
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
      <p id="aw-warning">
        <TriangleAlert size={17} />
        Reading can consume a one-time paste.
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
      <div className="aw-hero">
        <svg
          aria-hidden="true"
          className="aw-traces"
          viewBox="0 0 300 150"
          fill="none"
          stroke="currentColor"
        >
          {[0, 1, 2, 3, 4].map((i) => (
            <g key={i} transform={`translate(${i * 10} ${i * 12})`}>
              <path d="M0 88h60l52-52h60l32 32h80" />
              <circle cx="112" cy="36" r="4" fill="currentColor" />
              <circle cx="60" cy="88" r="3" fill="currentColor" />
            </g>
          ))}
        </svg>
        <div>
          <h1>Agent handoff</h1>
          <p>
            Create a paste with server-side encryption. The receipt includes the
            key, so share it only with a trusted agent.
          </p>
        </div>
        <button type="button" className="aw-primary" onClick={onCompose}>
          <LockKeyhole />
          Prepare agent paste
          <ArrowRight />
        </button>
      </div>
      <Reader />
      <Connect />
    </div>
  );
}
