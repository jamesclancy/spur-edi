'use client';
// Monaco with YAML (ADR-009, Q-069), bundled locally: @monaco-editor/react is pointed at the
// imported monaco-editor so it never loads Monaco from a CDN. monaco-yaml supplies completion and
// hover from grammar.v1.json (REQ-GRM-001); validation markers come from grammarMarkers, which
// names the schema path, so monaco-yaml's own validation is off.
import Editor, { loader } from '@monaco-editor/react';
import { grammarSchema } from '@spur/grammar';
import { useTheme } from '@spur/ui';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/esm/vs/editor/editor.all';
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution';
import { configureMonacoYaml, type JSONSchema } from 'monaco-yaml';
import { useEffect, useRef } from 'react';
import type { EditorMarker } from '../../lib/grammars/yaml';

// Monaco reads its worker factory from this global.
self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    if (label === 'yaml') {
      return new Worker(new URL('./yaml.worker.ts', import.meta.url), { type: 'module' });
    }
    return new Worker(new URL('./editor.worker.ts', import.meta.url), { type: 'module' });
  },
};

loader.config({ monaco });

const MODEL_URI = 'inmemory://spur/grammar.yaml';
configureMonacoYaml(monaco, {
  enableSchemaRequest: false,
  validate: false,
  completion: true,
  hover: true,
  schemas: [
    {
      fileMatch: [MODEL_URI],
      uri: 'inmemory://spur/grammar.v1.json',
      schema: grammarSchema as unknown as JSONSchema,
    },
  ],
});

export interface YamlEditorProps {
  value: string;
  onChange: (value: string) => void;
  readOnly: boolean;
  markers: readonly EditorMarker[];
  label: string;
}

/** The grammar YAML editor. Markers are replaced whenever `markers` changes. */
export default function YamlEditor({ value, onChange, readOnly, markers, label }: YamlEditorProps) {
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [choice] = useTheme();
  const dark =
    choice === 'dark' ||
    (choice === 'system' && globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches);

  const apply = () => {
    const model = editorRef.current?.getModel();
    if (!model) return;
    monaco.editor.setModelMarkers(
      model,
      'spur-grammar',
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
  useEffect(apply, [markers]);

  return (
    <div data-testid="grammar-yaml" data-markers={JSON.stringify(markers)}>
      <Editor
        height="60vh"
        language="yaml"
        path={MODEL_URI}
        value={value}
        theme={dark ? 'vs-dark' : 'vs'}
        onChange={(v) => onChange(v ?? '')}
        onMount={(editor) => {
          editorRef.current = editor;
          apply();
        }}
        options={{
          readOnly,
          minimap: { enabled: false },
          ariaLabel: label,
          automaticLayout: true,
          fixedOverflowWidgets: true,
          tabSize: 2,
          quickSuggestions: true,
        }}
      />
    </div>
  );
}
