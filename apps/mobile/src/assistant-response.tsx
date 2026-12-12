import { useCallback, useMemo, useState } from "react";
import { Linking, Pressable, Text, View, type TextStyle } from "react-native";
import Markdown, { type MarkdownStyles, type RenderRules } from "react-native-markdown-renderer";
import { assistantMarkdown, isSafeAssistantUrl } from "./assistant-markdown";
import { colors, ErrorNotice, s } from "./ui";

const textStyle = { color: colors.text, fontSize: 16, lineHeight: 24 };
const style: Partial<MarkdownStyles> = {
  text: textStyle,
  paragraph: { marginTop: 0, marginBottom: 6 },
  list: { marginBottom: 6 },
  headingContainer: { marginTop: 8, marginBottom: 4 },
  heading1: { fontSize: 21, lineHeight: 27 },
  heading2: { fontSize: 19, lineHeight: 25 },
  heading3: { fontSize: 17, lineHeight: 23 },
  link: { color: colors.blueDark, textDecorationLine: "underline" },
  codeInline: { backgroundColor: "#E2E4E7", color: colors.text },
  codeBlock: { backgroundColor: "#E2E4E7", color: colors.text },
};
const renderCodeBlock: RenderRules["fence"] = (node, _children, _parent, styles) => (
  <Text key={node.key} selectable style={styles.codeBlock as TextStyle}>
    {node.content.replace(/\n$/, "")}
  </Text>
);
const rules: RenderRules = {
  textgroup: (node, children) => (
    <Text key={node.key} selectable style={textStyle}>
      {children}
    </Text>
  ),
  image: (node) => (
    <Text key={node.key} selectable style={{ color: colors.muted }}>
      {node.attributes.alt ? `[Image: ${node.attributes.alt}]` : "[Image]"}
    </Text>
  ),
  code_block: renderCodeBlock,
  fence: renderCodeBlock,
};

export function AssistantResponse({ content }: { content: string }) {
  const [linkError, setLinkError] = useState("");
  const onLinkPress = useCallback((url: string) => {
    if (!isSafeAssistantUrl(url)) return false;
    setLinkError("");
    void Linking.openURL(url).catch((error) =>
      setLinkError(error instanceof Error ? error.message : String(error)),
    );
    return false;
  }, []);

  // Parse [source: kb:库名/文档] citations and render as styled badges.
  const sourceRegex = /\[source:\s*kb:([^\]]+)\]/gi;
  const sources = useMemo(() => {
    const matches: Array<{ index: number; text: string; label: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = sourceRegex.exec(content)) !== null) {
      matches.push({ index: m.index, text: m[0], label: m[1].trim() });
    }
    return matches;
  }, [content]);

  // If no source citations, render plain markdown.
  if (!sources.length) {
    return (
      <>
        <Markdown
          markdownit={assistantMarkdown}
          style={style}
          rules={rules}
          onLinkPress={onLinkPress}
        >
          {content}
        </Markdown>
        <ErrorNotice error={linkError} />
      </>
    );
  }

  // Split content around source tags and interleave badges.
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const source of sources) {
    if (source.index > last) {
      parts.push(
        <Markdown
          key={`md-${last}`}
          markdownit={assistantMarkdown}
          style={style}
          rules={rules}
          onLinkPress={onLinkPress}
        >
          {content.slice(last, source.index)}
        </Markdown>,
      );
    }
    parts.push(
      <Pressable
        key={`src-${source.index}`}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          backgroundColor: colors.sky,
          borderRadius: 8,
          paddingHorizontal: 9,
          paddingVertical: 4,
          alignSelf: "flex-start",
          marginVertical: 3,
        }}
      >
        <Text style={{ fontSize: 10, fontWeight: "600", color: colors.blueDark }}>
          📄 {source.label}
        </Text>
      </Pressable>,
    );
    last = source.index + source.text.length;
  }
  if (last < content.length) {
    parts.push(
      <Markdown
        key={`md-${last}`}
        markdownit={assistantMarkdown}
        style={style}
        rules={rules}
        onLinkPress={onLinkPress}
      >
        {content.slice(last)}
      </Markdown>,
    );
  }

  return (
    <View>
      {parts}
      <ErrorNotice error={linkError} />
    </View>
  );
}
