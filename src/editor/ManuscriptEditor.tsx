import { useEffect, useMemo, type CSSProperties } from 'react';
import { $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, $getSelection, type EditorState, type LexicalEditor } from 'lexical';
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
  readOnly?: boolean;
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  paragraphSpacing?: number;
  onRegisterFormat?: (handler: (format: 'bold' | 'italic' | 'underline' | 'strikethrough') => void) => void;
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


function PlainTextPastePlugin() {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      const plainText = event.clipboardData?.getData('text/plain');
      if (plainText === undefined || plainText.length === 0) return;
      event.preventDefault();
      event.stopPropagation();

      const normalized = plainText
        .replace(/\r\n?/g, '\n')
        .replace(/[\u2028\u2029]/g, '\n')
        .replace(/^\n+|\n+$/g, '');
      // Empty-looking lines also count when they contain full-width spaces,
      // non-breaking spaces, zero-width spaces, or a BOM.
      const blankLinePattern = /\n(?:[\t \u00A0\u3000\u200B\uFEFF]*\n)+/u;
      // Some copied TXT sources use one newline per paragraph instead of a blank line.
      // Prefer blank-line grouping; when none exist, treat each non-empty line as a paragraph.
      const blocks = (blankLinePattern.test(normalized)
        ? normalized.split(blankLinePattern)
        : normalized.split('\n'))
        .filter((block) => block.trim().length > 0);
      const paragraphs = blocks.map((block) => {
        const paragraph = $createParagraphNode();
        block.split('\n').forEach((line, index) => {
          if (index > 0) paragraph.append($createLineBreakNode());
          if (line.length > 0) paragraph.append($createTextNode(line));
        });
        return paragraph;
      });

      editor.update(() => {
        const selection = $getSelection();
        if (!selection) return;
        selection.insertNodes(paragraphs);
      });
    };
    return editor.registerRootListener((root, previousRoot) => {
      previousRoot?.removeEventListener('paste', handlePaste);
      root?.addEventListener('paste', handlePaste);
    });
  }, [editor]);
  return null;
}

function FormatRegistrar({ onRegister }: { onRegister?: Props['onRegisterFormat'] }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    onRegister?.((format) => editor.dispatchCommand(FORMAT_TEXT_COMMAND, format));
  }, [editor, onRegister]);
  return null;
}

export function ManuscriptEditor({ value, onChange, placeholder, readOnly = false, fontFamily, fontSize = 17, lineHeight = 1.65, paragraphSpacing = 0.55, onRegisterFormat }: Props) {
  const initialConfig = useMemo(() => ({
    namespace: 'CloudManuscriptEditor',
    theme: {
      paragraph: 'editor-paragraph',
      text: {
        bold: 'editor-text-bold',
        italic: 'editor-text-italic',
        underline: 'editor-text-underline',
        strikethrough: 'editor-text-strikethrough',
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
      <div className="lexical-editor" style={{ '--paragraph-spacing': `${paragraphSpacing}em` } as CSSProperties}>
        <FormatRegistrar onRegister={onRegisterFormat} />
        <PlainTextPastePlugin />
        <RichTextPlugin
          contentEditable={<ContentEditable contentEditable={!readOnly} className={`manuscript-input lexical-content${readOnly ? ' reading-only' : ''}`} style={{ fontFamily, fontSize: `${fontSize}px`, lineHeight, "--editor-line-height": lineHeight } as CSSProperties} aria-label="故事正文" />}
          placeholder={<div className="editor-placeholder">{placeholder}</div>}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <HistoryPlugin />
        <OnChangePlugin onChange={handleChange} />
      </div>
    </LexicalComposer>
  );
}
