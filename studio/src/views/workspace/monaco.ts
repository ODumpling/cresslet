// Monaco (VS Code's editor, MIT) for the workspace: its workers, the studio's themes and the TypeScript service's
// setup, once per page. The Engine (engine.ts) owns the editor and its models.
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import TsWorker from "monaco-editor/languages/features/typescript/ts.worker?worker";
import JsonWorker from "monaco-editor/languages/features/json/json.worker?worker";
import CssWorker from "monaco-editor/languages/features/css/css.worker?worker";
import HtmlWorker from "monaco-editor/languages/features/html/html.worker?worker";

export { monaco };

self.MonacoEnvironment = {
  getWorker(_id, label) {
    switch (label) {
      case "typescript":
      case "javascript":
        return new TsWorker();
      case "json":
        return new JsonWorker();
      case "css":
      case "scss":
      case "less":
        return new CssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new HtmlWorker();
      default:
        return new EditorWorker();
    }
  },
};

// ⌘End / ⌘Home go to the end / start of the file on macOS too (Monaco's own are ⌘↓ / ⌘↑ there; those still work).
monaco.editor.addKeybindingRules([
  { keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.End, command: "cursorBottom" },
  { keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.Home, command: "cursorTop" },
]);

const ts = monaco.typescript;
/** TypeScript's `moduleResolution: "bundler"` (TS ≥ 5.0; Monaco's enum stops at NodeJs). */
const BUNDLER = 100 as monaco.typescript.ModuleResolutionKind;
const JSX: Record<string, monaco.typescript.JsxEmit> = {
  preserve: ts.JsxEmit.Preserve, react: ts.JsxEmit.React, "react-native": ts.JsxEmit.ReactNative,
  "react-jsx": ts.JsxEmit.ReactJSX, "react-jsxdev": ts.JsxEmit.ReactJSXDev,
};

/** A tsconfig.json's text, loosely (comments and trailing commas allowed); null if it isn't one. */
function parseTsconfig(text: string): { compilerOptions?: Record<string, unknown> } | null {
  try {
    const json = text
      .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith('"') ? m : ""))
      .replace(/,(\s*[}\]])/g, "$1");
    const v = JSON.parse(json);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/** The compiler options for the project: sensible defaults for a Vite app, then what its tsconfig.json says. */
export function setCompilerOptions(tsconfig: string | null) {
  const own = (tsconfig && parseTsconfig(tsconfig)?.compilerOptions) || {};
  const opts: monaco.typescript.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: BUNDLER,
    jsx: JSX[String(own.jsx ?? "react-jsx").toLowerCase()] ?? ts.JsxEmit.ReactJSX,
    allowJs: true,
    allowNonTsExtensions: true,
    allowImportingTsExtensions: true,
    esModuleInterop: true,
    isolatedModules: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    noEmit: true,
    lib: ["esnext", "dom", "dom.iterable"],
  };
  for (const k of ["strict", "jsxImportSource", "baseUrl", "paths", "noUnusedLocals", "noUnusedParameters", "noImplicitAny", "strictNullChecks", "types", "experimentalDecorators"]) {
    if (own[k] !== undefined) opts[k] = own[k] as monaco.typescript.CompilerOptions[string];
  }
  ts.typescriptDefaults.setCompilerOptions(opts);
  ts.javascriptDefaults.setCompilerOptions({ ...opts, checkJs: false });
}

/** Type declarations (node_modules' .d.ts and package.json files) the TypeScript service resolves imports against. */
export function setTypeLibs(libs: { path: string; content: string }[]) {
  // Not Uri.toString(): it would encode `@types` as `%40types`, and the paths the service resolves imports to wouldn't match.
  const extra = libs.map((l) => ({ filePath: `file:///${l.path}`, content: l.content }));
  ts.typescriptDefaults.setExtraLibs(extra);
  ts.javascriptDefaults.setExtraLibs(extra);
}

/** A project file's model URI. */
export const fileUri = (path: string) => monaco.Uri.file(`/${path}`);

/** The studio's themes (on Monaco's own): its surface, gutter and widgets. Monaco has one theme per page. */
export function applyTheme(dark: boolean) {
  // The studio's CSS color tokens as #rrggbb[aa]: Monaco's token theme throws on short hex, and the CSS minifier
  // shortens #ffffff to #fff.
  const css = getComputedStyle(document.documentElement);
  const hex = (n: string, fallback: string) => {
    const v = css.getPropertyValue(n).trim();
    if (/^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return v;
    if (/^#[0-9a-f]{3,4}$/i.test(v)) return "#" + [...v.slice(1)].map((c) => c + c).join("");
    return fallback;
  };
  const name = dark ? "cresslet-dark" : "cresslet-light";
  monaco.editor.defineTheme(name, {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": hex("--surface", dark ? "#111114" : "#ffffff"),
      "editorGutter.background": hex("--surface", dark ? "#111114" : "#ffffff"),
      "editorLineNumber.foreground": hex("--text-3", dark ? "#8e8e98" : "#63636e"),
      "editorLineNumber.activeForeground": hex("--text", dark ? "#ededf0" : "#18181b"),
      "editorWidget.background": hex("--surface-2", dark ? "#18181c" : "#f6f6f7"),
      "editorWidget.border": hex("--line", dark ? "#26262d" : "#e4e4e7"),
      "minimap.background": hex("--surface", dark ? "#111114" : "#ffffff"),
    },
  });
  monaco.editor.setTheme(name);
}

const LANGS: [RegExp, string][] = [
  [/\.(?:ts|mts|cts|tsx)$/, "typescript"],
  [/\.(?:js|mjs|cjs|jsx)$/, "javascript"],
  [/\.jsonc?$|(?:^|\/)tsconfig[^/]*\.json$/, "json"],
  [/\.css$/, "css"], [/\.scss$/, "scss"], [/\.less$/, "less"],
  [/\.(?:html?|vue|svelte|astro)$/, "html"], [/\.(?:md|markdown|mdx)$/, "markdown"], [/\.ya?ml$/, "yaml"],
  [/\.sql$/, "sql"], [/\.(?:sh|bash|zsh)$/, "shell"], [/\.svg$|\.xml$/, "xml"],
  [/\.toml$|\.ini$|(?:^|\/)\.env[^/]*$|\.dev\.vars$/, "ini"], [/(?:^|\/)Dockerfile$/, "dockerfile"], [/\.py$/, "python"],
];
/** The language Monaco highlights a path as (plain text otherwise). */
export const languageFor = (path: string) => LANGS.find(([re]) => re.test(path))?.[1] ?? "plaintext";

/** Files the TypeScript service needs as models (so imports between them resolve), besides the open one. */
export const isCode = (path: string) => /\.(?:[mc]?[jt]sx?|json)$/.test(path) && !path.endsWith(".d.ts.map");
