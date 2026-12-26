import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import rehypeKatex from "rehype-katex";
import type { Pluggable } from "unified";

import { CodeBlock } from "./CopyButton";

const REHYPE_PLUGINS: Pluggable[] = [[rehypeKatex, { throwOnError: false, errorColor: "#fb7185" }]];

function SafeImage({ src, alt, title }: { src?: string | Blob; alt?: string; title?: string }) {
  const url = typeof src === "string" ? src.trim() : "";
  if (!url) return null;
  const isRemote = /^[a-z][a-z0-9+.-]*:/i.test(url)
    ? !/^(data|blob):/i.test(url)
    : url.startsWith("//");
  if (isRemote) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer">
        {alt ? `[image: ${alt}]` : "[remote image]"}
      </a>
    );
  }
  return <img src={url} alt={alt ?? ""} title={title} />;
}

const COMPONENTS: Components = {
  a: ({ href, children, title }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" title={title}>
      {children}
    </a>
  ),
  img: ({ src, alt, title }) => <SafeImage src={src} alt={alt} title={title} />,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  code: ({ className, children }) => {
    const isBlock = Boolean(className?.includes("language-"));
    if (isBlock) return <code className={className}>{children}</code>;
    return <code>{children}</code>;
  },
  table: ({ children }) => (
    <div className="md-table-wrap">
      <table>{children}</table>
    </div>
  ),
};

export function Markdown({
  text,
  className = "msg-body",
  breaks = false,
}: {
  text: string;
  className?: string;
  breaks?: boolean;
}) {
  return (
    <div className={className}>
      <ReactMarkdown
        remarkPlugins={breaks ? [remarkGfm, remarkBreaks, remarkMath] : [remarkGfm, remarkMath]}
        rehypePlugins={REHYPE_PLUGINS}
        components={COMPONENTS}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
