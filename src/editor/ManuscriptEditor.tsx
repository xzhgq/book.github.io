import { useMemo } from 'react';
import { $createParagraphNode, $createTextNode, $getRoot, type EditorState, type LexicalEditor } from 'lexical';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { FORMAT_TEXT_COMMAND } from 'lexical';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';

type Props = {
  value: string;
  onChange: (plainText: string, serializedState: string) => void;
  placeholder: string;
};

function createInitialState(serialized: string) {
  if (!serialized) return undefined;
  try {
    const parsed = JSON.parse(serialized);
    if (parsed && typeof parsed === 'object' && parsed.root) return serialized;
  } catch {
    // Older documents stored plain text in editorState. Convert them below.
  }
  return (editor: LexicalEditor) => {
    editor.update(() => {
      const root = $getRoot();
      root.clear();
      const lines = serialized.split('\n');
      for (const line of lines) {
        const paragraph = $createParagraphNode();
        if (line) paragraph.append($createTextNode(line));
        root.append(paragraph);
      }
    });
  };
}

function FormattingToolbar() {
  const [editor] = useLexicalComposerContext();
  return (
    <div className="editor-toolbar" role="toolbar" aria-label="文字格式">
      <button type="button" aria-label="粗體" onClick={() => editor.dispatchCommand(FORMAT_TEXT_COMMAND, 'bold')}><strong>B</strong></button>
      <button type="button" aria-label="斜體" onClick={() => editor.dispatchCommand(FORMAT_TEXT_COMMAND, 'italic')}><em>I</em></button>
      <button type="button" aria-label="底線" onClick={() => editor.dispatchCommand(FORMAT_TEXT_COMMAND, 'underline')}><span style={{ textDecoration: 'underline' }}>U</span></button>
    </div>
  );
}

export function ManuscriptEditor({ value, onChange, placeholder }: Props) {
  const initialConfig = useMemo(() => ({
    namespace: 'CloudManuscriptEditor',
    theme: {
      paragraph: 'editor-paragraph',
      text: {
        bold: 'editor-text-bold',
        italic: 'editor-text-italic',
        underline: 'editor-text-underline',
      },
    },
    editorState: createInitialState(value),
    onError(error: Error) { throw error; },
  }), [value]);

  const handleChange = (state: EditorState) => {
    const plainText = state.read(() => $getRoot().getTextContent());
    onChange(plainText, JSON.stringify(state.toJSON()));
  };

  return (
    <LexicalComposer initialConfig={initialConfig}>
      <div className="lexical-editor">
        <FormattingToolbar />
        <RichTextPlugin
          contentEditable={<ContentEditable className="manuscript-input lexical-content" aria-label="故事正文" onClick={(event) => { if (event.currentTarget.isContentEditable) event.currentTarget.focus(); }} /> }
          placeholder={<div className="editor-placeholder">{placeholder}</div>}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <HistoryPlugin />
        <OnChangePlugin onChange={handleChange} />
      </div>
    </LexicalComposer>
  );
}
