'use client';
// The mapping studio's code pane (WP-511): Monaco TypeScript with the SDK and the generated
// message types as extra libs (REQ-GRM-013), so wrong paths and fields are type errors. TypeScript
// shows no documentation for string-literal paths (Q-230), so hover and completion providers
// answer them from WP-206's lookup (lib/mappings/docs.ts). Bundled locally, as the YAML editor.
import Editor, { loader } from '@monaco-editor/react';
import { useTheme } from '@spur/ui';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/esm/vs/editor/editor.all';
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution';
import 'monaco-editor/esm/vs/language/typescript/monaco.contribution';
import { useEffect, useRef, useState } from 'react';
import { completionsAt, hoverAt, type StudioGrammars } from '../../lib/mappings/docs';
import type { EditorMarker } from '../../lib/mappings/markers';
import { type ExtraLib, MAPPING_MODEL_PATH } from '../../lib/mappings/types';
import '../monaco-env';
import { editorTheme } from '../monaco-theme';

loader.config({ monaco });

const ts = monaco.languages.typescript;
ts.typescriptDefaults.setCompilerOptions({
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.NodeJs,
  strict: true,
  noEmit: true,
  allowNonTsExtensions: true,
  lib: ['es2023'],
});

/** The extra libs last given to TypeScript, so equal libs are not set again. */
let libsKey = '';

// The providers are registered once and read the open studio's grammars from here.
let grammarsNow: StudioGrammars = {};
const isMappingModel = (model: monaco.editor.ITextModel) =>
  model.uri.toString() === monaco.Uri.parse(MAPPING_MODEL_PATH).toString();

const rangeOf = (model: monaco.editor.ITextModel, start: number, end: number) =>
  monaco.Range.fromPositions(model.getPositionAt(start), model.getPositionAt(end));

monaco.languages.registerHoverProvider('typescript', {
  provideHover(model, position) {
    if (!isMappingModel(model)) return null;
    const hover = hoverAt(model.getValue(), model.getOffsetAt(position), grammarsNow);
    if (!hover) return null;
    return {
      range: rangeOf(model, hover.start, hover.end),
      contents: hover.contents.map((value) => ({ value })),
    };
  },
});

monaco.languages.registerCompletionItemProvider('typescript', {
  triggerCharacters: ["'", '"', '/'],
  provideCompletionItems(model, position) {
    if (!isMappingModel(model)) return { suggestions: [] };
    const items = completionsAt(model.getValue(), model.getOffsetAt(position), grammarsNow);
    return {
      suggestions: items.map((item, i) => ({
        label: item.label,
        insertText: item.insertText,
        detail: item.detail,
        documentation: { value: item.documentation },
        kind:
          item.kind === 'group'
            ? monaco.languages.CompletionItemKind.Folder
            : monaco.languages.CompletionItemKind.Field,
        sortText: String(i).padStart(5, '0'),
        range: rangeOf(model, item.start, item.end),
      })),
      incomplete: false,
    };
  },
});

export interface GoTo {
  line: number;
  column: number;
  /** Changes on every request, so asking for the same line twice moves the cursor again. */
  nonce: number;
}

export interface MappingEditorProps {
  value: string;
  onChange: (value: string) => void;
  readOnly: boolean;
  /** Compile and runtime markers from the API. */
  markers: readonly EditorMarker[];
  libs: readonly ExtraLib[];
  grammars: StudioGrammars;
  label: string;
  goTo: GoTo | null;
}

interface Problem {
  line: number;
  column: number;
  message: string;
}

/** The code editor. Type errors come from TypeScript; markers are replaced when they change. */
export default function MappingEditor(props: MappingEditorProps) {
  const { value, onChange, readOnly, markers, libs, grammars, label, goTo } = props;
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [choice] = useTheme();
  const dark =
    choice === 'dark' ||
    (choice === 'system' && globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches);

  useEffect(() => {
    grammarsNow = grammars;
  }, [grammars]);
  useEffect(() => {
    // Setting extra libs restarts the TypeScript worker, and diagnostics for edits made during
    // the restart can be lost; re-renders that rebuild equal libs (code meanings arriving later)
    // must not restart it.
    const key = JSON.stringify(libs);
    if (key === libsKey) return;
    libsKey = key;
    ts.typescriptDefaults.setExtraLibs(libs.map((l) => ({ ...l })));
  }, [libs]);

  const applyMarkers = () => {
    const model = editorRef.current?.getModel();
    if (!model) return;
    monaco.editor.setModelMarkers(
      model,
      'spur-mapping',
      markers.map((m) => ({
        severity: monaco.MarkerSeverity.Error,
        message: m.message,
        startLineNumber: m.startLine,
        startColumn: m.startColumn,
        endLineNumber: m.endLine,
        endColumn: m.endColumn,
      })),
    );
  };
  useEffect(applyMarkers, [markers]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !goTo) return;
    editor.setPosition({ lineNumber: goTo.line, column: goTo.column });
    editor.revealLineInCenter(goTo.line);
    editor.focus();
  }, [goTo]);

  useEffect(() => {
    const uri = monaco.Uri.parse(MAPPING_MODEL_PATH);
    const read = () =>
      setProblems(
        monaco.editor
          .getModelMarkers({ resource: uri })
          .filter((m) => m.severity === monaco.MarkerSeverity.Error)
          .map((m) => ({ line: m.startLineNumber, column: m.startColumn, message: m.message })),
      );
    const sub = monaco.editor.onDidChangeMarkers((uris) => {
      if (uris.some((u) => u.toString() === uri.toString())) read();
    });
    return () => sub.dispose();
  }, []);

  return (
    <div data-testid="mapping-code" data-markers={JSON.stringify(markers)}>
      <Editor
        height="60vh"
        language="typescript"
        path={MAPPING_MODEL_PATH}
        value={value}
        theme={editorTheme(dark)}
        onChange={(v) => onChange(v ?? '')}
        onMount={(editor) => {
          editorRef.current = editor;
          applyMarkers();
          if (goTo) {
            editor.setPosition({ lineNumber: goTo.line, column: goTo.column });
            editor.revealLineInCenter(goTo.line);
          }
        }}
        options={{
          readOnly,
          minimap: { enabled: false },
          ariaLabel: label,
          automaticLayout: true,
          fixedOverflowWidgets: true,
          tabSize: 2,
          quickSuggestions: { strings: true, other: true, comments: false },
        }}
      />
      <div aria-live="polite" className="mt-1 text-sm text-fg-muted" data-testid="mapping-problems">
        {problems.length === 0 ? (
          <p>No problems.</p>
        ) : (
          <>
            <p>
              {problems.length} problem{problems.length === 1 ? '' : 's'}:
            </p>
            <ul className="list-disc pl-5">
              {problems.slice(0, 5).map((p, i) => (
                <li key={i}>
                  Line {p.line}, column {p.column}: {p.message}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
