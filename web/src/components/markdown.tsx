import type * as React from "react";
import { defaultRehypePlugins, type ExtraProps, Streamdown, useIsCodeFenceIncomplete } from "streamdown";
import { Mention } from "@/components/mentions";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@/components/ui/code-block";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { rehypeMentions } from "@/lib/mentions";

export function Markdown({
  children,
  streaming = false,
  mentions = false,
}: {
  children: string;
  streaming?: boolean;
  /** Makes @usernames clickable. Only inside a `MentionsProvider`. */
  mentions?: boolean;
}) {
  return (
    <Streamdown
      mode={streaming ? "streaming" : "static"}
      isAnimating={streaming}
      components={mentions ? mentionComponents : components}
      {...(mentions ? { rehypePlugins: mentionPlugins } : {})}
      className="flex flex-col gap-3 text-sm leading-relaxed"
    >
      {children}
    </Streamdown>
  );
}

function MarkdownCodeBlock({ code, language }: { code: string; language: string }) {
  const incomplete = useIsCodeFenceIncomplete();
  const lines = useHighlightedCode(code, language);

  return (
    <CodeBlock>
      <CodeBlockHeader>
        <CodeBlockTitle>{language || "text"}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={code} disabled={incomplete} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent>
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}

function MarkdownCode({ node: _node, className, children, ...props }: React.ComponentProps<"code"> & ExtraProps) {
  if (!("data-block" in props)) {
    return (
      <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.9em]" {...props}>
        {children}
      </code>
    );
  }

  return (
    <MarkdownCodeBlock
      code={typeof children === "string" ? children : ""}
      language={/language-(\S+)/.exec(className ?? "")?.[1] ?? ""}
    />
  );
}

function MarkdownImage({ alt }: React.ComponentProps<"img"> & ExtraProps) {
  return alt ? <span className="text-muted-foreground">[{alt}]</span> : null;
}

function MarkdownMention({ username, children }: { username?: unknown; children?: React.ReactNode }) {
  return typeof username === "string" ? <Mention username={username}>{children}</Mention> : children;
}

const components = { code: MarkdownCode, img: MarkdownImage };

// After the defaults, so the sanitizer doesn't drop the element it adds.
const mentionPlugins = [...Object.values(defaultRehypePlugins), rehypeMentions];
const mentionComponents = { ...components, mention: MarkdownMention };
