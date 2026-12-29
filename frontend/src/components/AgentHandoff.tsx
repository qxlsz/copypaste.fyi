import { useEffect, useState } from "react";
import { Bot, Check, Copy } from "lucide-react";
import { agentReceipt } from "../lib/agent";
import { OpenWithAgents } from "./OpenWithAgents";
import type { OpenAgentId } from "../lib/openAgents";

interface Props {
  url: string;
  secret?: string;
  algorithm?: string;
  suggested?: OpenAgentId | null;
  burn?: boolean;
  primary?: boolean;
}

export function AgentHandoff({ url, secret, algorithm, suggested, burn, primary }: Props) {
  const [status, setStatus] = useState<"idle" | "pending" | "copied" | "error">("idle");
  useEffect(() => {
    if (status !== "copied") return;
    const timer = window.setTimeout(() => setStatus("idle"), 2400);
    return () => window.clearTimeout(timer);
  }, [status]);

  const copy = async () => {
    setStatus("pending");
    try {
      await navigator.clipboard.writeText(agentReceipt(url, secret, algorithm));
      setStatus("copied");
    } catch {
      setStatus("error");
    }
  };

  return (
    <section className="handoff" aria-label="AI agent handoff">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <Bot size={20} className="text-accent" />
          AI agent
        </h2>
        <button
          className={primary ? "primary ml-auto" : "tool ml-auto"}
          type="button"
          onClick={copy}
          disabled={status === "pending"}
          aria-describedby="receipt-info"
          aria-label="Copy agent receipt"
        >
          {status === "copied" ? <Check /> : <Copy />}
          {status === "pending"
            ? "Copying…"
            : status === "copied"
              ? "Receipt copied"
              : "Copy agent receipt"}
        </button>
      </div>
      <p id="receipt-info" className="mt-2 text-sm leading-relaxed text-muted-foreground">
        Give the JSON receipt to a trusted agent so it can fetch this paste.
        {secret ? (
          <strong className="text-text">
            {" "}
            It contains the decryption key. Anyone with it can read the paste.
          </strong>
        ) : (
          " Anyone with the link can read it."
        )}
        {burn && " A fetch can burn the paste."}
      </p>
      <span role="status" className={status === "error" ? "text-danger" : "sr-only"}>
        {status === "error"
          ? "Could not copy the receipt. Allow clipboard access and try again."
          : status === "copied"
            ? "Agent receipt copied."
            : ""}
      </span>
      <details open={!!suggested} className="mt-3">
        <summary className="text-sm font-medium">
          Open link in {suggested ? suggested + " or " : ""}another app
        </summary>
        <p className="my-2 text-xs text-muted-foreground">
          Choosing an app shares the link only. Keys stay here.
        </p>
        <OpenWithAgents url={url} />
      </details>
    </section>
  );
}
