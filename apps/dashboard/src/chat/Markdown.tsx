import { useState, type ComponentProps } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** A fenced code block with a copy button. */
function CodeBlock({ children, ...props }: ComponentProps<'pre'>) {
  const [copied, setCopied] = useState(false);
  const copy = (target: HTMLElement) => {
    const text = target.closest('.code-block')?.querySelector('pre')?.innerText;
    if (!text) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="code-block">
      <button
        type="button"
        className="copy-code"
        onClick={(event) => copy(event.currentTarget)}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
      <pre {...props}>{children}</pre>
    </div>
  );
}

/** Element props without the syntax-tree node react-markdown adds. */
function dom<T extends { node?: unknown }>(props: T): Omit<T, 'node'> {
  const copy = { ...props };
  delete copy.node;
  return copy;
}

const components: Components = {
  pre: (props) => <CodeBlock {...dom(props)} />,
  a: (props) => <a {...dom(props)} target="_blank" rel="noopener noreferrer" />,
  table: (props) => (
    <div className="table-scroll">
      <table {...dom(props)} />
    </div>
  ),
};

/**
 * A model's reply as formatted text: headings, emphasis, lists, tables, code
 * and links. Raw HTML in the reply is shown as text, never rendered.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="reply markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
