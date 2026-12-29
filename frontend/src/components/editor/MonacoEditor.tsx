import type { Monaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";

import type { PasteFormat } from "../../api/types";
import { useTheme } from "../../theme/ThemeContext";

export interface MonacoEditorProps {
  value: string;
  onChange?: (value: string) => void;
  format: PasteFormat;
  height?: string | number;
  readOnly?: boolean;
  className?: string;
}

const formatToLanguage = (format: PasteFormat): string => {
  switch (format) {
    case "markdown":
      return "markdown";
    case "json":
      return "json";
    case "javascript":
      return "javascript";
    case "typescript":
      return "typescript";
    case "python":
      return "python";
    case "rust":
      return "rust";
    case "go":
      return "go";
    case "cpp":
      return "cpp";
    case "kotlin":
      return "kotlin";
    case "java":
      return "java";
    case "csharp":
      return "csharp";
    case "php":
      return "php";
    case "ruby":
      return "ruby";
    case "bash":
      return "shell";
    case "yaml":
      return "yaml";
    case "sql":
      return "sql";
    case "swift":
      return "swift";
    case "html":
      return "html";
    case "css":
      return "css";
    case "code":
      return "plaintext";
    case "plain_text":
    default:
      return "plaintext";
  }
};

const prompt = "Type here or paste…";

type EditorModule = typeof import("@monaco-editor/react");

export const MonacoEditor = ({
  value,
  onChange,
  format,
  height = "60vh",
  readOnly = false,
  className,
}: MonacoEditorProps) => {
  const { theme } = useTheme();
  const restoreFocus = useRef(false);
  const [editorModule, setEditorModule] = useState<EditorModule | null>(null);
  const [isMobile, setIsMobile] = useState(
    () => window.matchMedia?.("(max-width: 768px)").matches ?? false,
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    if (node.value !== value) node.value = value;
  }, [value]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }

    const mediaQuery = window.matchMedia("(max-width: 768px)");

    const updateMobile = (event: MediaQueryList | MediaQueryListEvent) => {
      setIsMobile(event.matches);
    };

    updateMobile(mediaQuery);

    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", updateMobile);
    } else if (typeof mediaQuery.addListener === "function") {
      mediaQuery.addListener(updateMobile);
    }

    return () => {
      if (typeof mediaQuery.removeEventListener === "function") {
        mediaQuery.removeEventListener("change", updateMobile);
      } else if (typeof mediaQuery.removeListener === "function") {
        mediaQuery.removeListener(updateMobile);
      }
    };
  }, []);

  useEffect(() => {
    if (isMobile) return;

    let cancelled = false;
    Promise.all([import("@monaco-editor/react"), import("./monacoEnvironment")])
      .then(([module, { configureMonaco }]) => {
        if (!cancelled) {
          module.loader.config({ monaco: configureMonaco() });
          restoreFocus.current = document.activeElement === textareaRef.current;
          setEditorModule(module);
        }
      })
      .catch(() => {
        setEditorModule(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isMobile]);

  const language = useMemo(() => formatToLanguage(format), [format]);
  const editorTheme = useMemo(
    () => (theme === "dark" ? "copypaste-dark" : "copypaste-light"),
    [theme],
  );
  const handleChange = useCallback(
    (content: string | undefined) => {
      onChange?.(content ?? "");
    },
    [onChange],
  );
  const resolvedHeight = height;
  const isFillHeight = typeof resolvedHeight === "string" && resolvedHeight.includes("%");
  const fillStyle = isFillHeight
    ? { minHeight: 0, height: "100%" as const }
    : {
        minHeight: resolvedHeight,
        height: resolvedHeight,
        maxHeight: resolvedHeight,
      };
  const handleBeforeMount = useCallback((monaco: Monaco) => {
    monaco.editor.defineTheme("copypaste-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "keyword", foreground: "86B9FF" },
        { token: "comment", foreground: "81858B" },
        { token: "string", foreground: "74EACD" },
      ],
      colors: {
        "editor.foreground": "#EFF0F2",
        "editorCursor.foreground": "#A8EBBE",
        "editorLineNumber.foreground": "#81858B",
        "editor.background": "#00000000",
        "editorGutter.background": "#00000000",
        "minimap.background": "#00000000",
      },
    });
    monaco.editor.defineTheme("copypaste-light", {
      base: "vs",
      inherit: true,
      rules: [
        { token: "keyword", foreground: "244CB1" },
        { token: "comment", foreground: "62656b" },
        { token: "string", foreground: "006B56" },
      ],
      colors: {
        "editor.foreground": "#1c1d20",
        "editorCursor.foreground": "#166747",
        "editorLineNumber.foreground": "#62656b",
        "editor.background": "#FFFFFF00",
        "editorGutter.background": "#FFFFFF00",
        "minimap.background": "#FFFFFF00",
      },
    });
  }, []);
  const handleMount = useCallback((editorInstance: editor.IStandaloneCodeEditor) => {
    if (restoreFocus.current && document.activeElement === document.body) editorInstance.focus();
    // Disable problematic IntelliSense features that cause control access errors
    editorInstance.updateOptions({
      quickSuggestions: false,
      parameterHints: { enabled: false },
      suggestOnTriggerCharacters: false,
      acceptSuggestionOnEnter: "off",
      tabCompletion: "off",
      wordBasedSuggestions: "off",
    });
  }, []);

  if (isMobile || !editorModule) {
    if (readOnly) {
      return (
        <pre
          className={clsx(
            "overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-surface p-4 font-mono text-base text-text md:text-sm",
            className,
          )}
          style={fillStyle}
        >
          {value}
        </pre>
      );
    }

    return (
      <textarea
        ref={textareaRef}
        id="content"
        defaultValue={value}
        onInput={(event) => onChange?.(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (
            format === "plain_text" ||
            event.shiftKey ||
            event.key !== "Tab" ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey
          ) {
            return;
          }
          event.preventDefault();
          const node = event.currentTarget;
          const start = node.selectionStart;
          const end = node.selectionEnd;
          const next = `${node.value.slice(0, start)}  ${node.value.slice(end)}`;
          node.value = next;
          node.selectionStart = node.selectionEnd = start + 2;
          onChange?.(next);
        }}
        className={clsx(
          "h-full w-full resize-none rounded-none border-0 bg-transparent p-4 font-mono text-base text-text placeholder:text-muted-foreground focus:outline-none md:text-sm",
          className,
        )}
        placeholder={prompt}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        autoFocus={!isMobile}
        enterKeyHint="enter"
        wrap="soft"
        style={fillStyle}
      />
    );
  }

  const EditorComponent = editorModule.default;

  // Prose formats benefit from word-wrap; code formats should preserve indentation.
  const isProseFormat = format === "plain_text" || format === "markdown";

  return (
    <EditorComponent
      className={className}
      height={resolvedHeight}
      language={language}
      value={value}
      theme={editorTheme}
      options={{
        ariaLabel: readOnly ? "Paste content" : "Content",
        placeholder: readOnly ? undefined : prompt,
        fontSize: isProseFormat ? 18 : 16,
        cursorBlinking: "solid",
        lineDecorationsWidth: isProseFormat ? 0 : 14,
        lineHeight: 29,
        padding: { top: 18, bottom: 18 },
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        minimap: { enabled: false },
        // Show line numbers for code formats; off for prose
        lineNumbers: isProseFormat ? "off" : "on",
        glyphMargin: false,
        folding: false,
        renderLineHighlight: "none",
        bracketPairColorization: { enabled: false },
        overviewRulerBorder: false,
        overviewRulerLanes: 0,
        scrollBeyondLastLine: false,
        // Wrap prose; preserve indentation structure for code
        wordWrap: isProseFormat ? "on" : "off",
        automaticLayout: true,
        smoothScrolling: !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
        renderWhitespace: "none",
        tabSize: 2,
        readOnly,
        domReadOnly: readOnly,
        // Disable IntelliSense features that cause control access errors
        quickSuggestions: false,
        parameterHints: { enabled: false },
        suggestOnTriggerCharacters: false,
        acceptSuggestionOnEnter: "off",
        tabCompletion: "off",
        wordBasedSuggestions: "off",
        hover: { enabled: "off" },
        // contextmenu: false prevents Monaco's IDE-specific context menu;
        // the browser's native context menu (copy/paste/select-all) still works.
        contextmenu: false,
      }}
      beforeMount={handleBeforeMount}
      onMount={handleMount}
      onChange={handleChange}
    />
  );
};
