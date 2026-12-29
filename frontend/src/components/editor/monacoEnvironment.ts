import * as monaco from "monaco-editor";
import CssWorker from "monaco-editor/language/css/css.worker.js?worker";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker";
import TypeScriptWorker from "monaco-editor/language/typescript/ts.worker.js?worker";

interface MonacoWorkerEnvironment {
  getWorker: (moduleId: string, label: string) => Worker;
}

type MonacoGlobal = typeof globalThis & {
  MonacoEnvironment?: MonacoWorkerEnvironment;
};

let configured = false;

export const configureMonaco = () => {
  if (!configured) {
    (globalThis as MonacoGlobal).MonacoEnvironment = {
      getWorker: (_moduleId, label) => {
        if (label === "json") return new JsonWorker();
        if (["css", "less", "scss"].includes(label)) return new CssWorker();
        if (["html", "handlebars", "razor"].includes(label)) {
          return new HtmlWorker();
        }
        if (["javascript", "typescript"].includes(label)) {
          return new TypeScriptWorker();
        }
        return new EditorWorker();
      },
    };
    configured = true;
  }

  return monaco;
};
