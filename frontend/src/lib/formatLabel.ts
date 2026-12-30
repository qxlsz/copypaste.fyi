export const formatLabel = (format: string) => {
  switch (format) {
    case "plain_text":
      return "Plain Text";
    case "markdown":
      return "Markdown";
    case "code":
      return "Code";
    case "json":
      return "JSON";
    case "javascript":
      return "JavaScript";
    case "typescript":
      return "TypeScript";
    case "python":
      return "Python";
    case "rust":
      return "Rust";
    case "go":
      return "Go";
    case "cpp":
      return "C++";
    case "kotlin":
      return "Kotlin";
    case "java":
      return "Java";
    case "csharp":
      return "C#";
    case "php":
      return "PHP";
    case "ruby":
      return "Ruby";
    case "bash":
      return "Bash";
    case "yaml":
      return "YAML";
    case "sql":
      return "SQL";
    case "swift":
      return "Swift";
    case "html":
      return "HTML";
    case "css":
      return "CSS";
    default:
      return format;
  }
};
