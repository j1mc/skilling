import { useMemo } from "react";
import { Heading } from "@astryxdesign/core/Heading";
import { HoverCard } from "@astryxdesign/core/HoverCard";
import { VStack } from "@astryxdesign/core/Layout";
import { Link } from "@astryxdesign/core/Link";
import { Markdown } from "@astryxdesign/core/Markdown";
import {
  createMarkdownPlugin,
  createMarkdownTextTransform,
  type MarkdownExtensionNode,
} from "@astryxdesign/core/Markdown/plugins";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type { KbGlossaryItemDto } from "../../../shared/contracts.js";

type GlossaryExtensionNode = MarkdownExtensionNode<
  "skilling-glossary",
  "glossaryTerm",
  {
    matchedText: string;
    slug: string;
    term: string;
    definition: string;
  },
  "inline"
>;

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildGlossaryPlugin(
  items: KbGlossaryItemDto[],
  excludeSlug?: string
) {
  const phraseToItem = new Map<string, KbGlossaryItemDto>();
  for (const item of items) {
    if (excludeSlug && item.slug === excludeSlug) continue;
    const candidates = [item.term, ...item.aliases];
    for (const rawPhrase of candidates) {
      const phrase = rawPhrase.trim();
      if (phrase.length < 2) continue;
      const key = phrase.toLowerCase();
      if (!phraseToItem.has(key)) {
        phraseToItem.set(key, item);
      }
    }
  }

  if (phraseToItem.size === 0) return null;

  const sortedPhrases = Array.from(phraseToItem.keys()).sort(
    (a, b) => b.length - a.length
  );
  const alternation = sortedPhrases.map(escapeRegex).join("|");
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_])(${alternation})(?![A-Za-z0-9_])`,
    "gi"
  );

  return createMarkdownPlugin<"skilling-glossary", GlossaryExtensionNode>({
    name: "skilling-glossary",
    apiVersion: 1,
    transform: createMarkdownTextTransform<GlossaryExtensionNode>({
      pattern,
      replace(match, context) {
        if (context.parentType === "heading") {
          return { type: "text", value: match[0] };
        }
        const hit = phraseToItem.get(match[0].toLowerCase());
        if (!hit) {
          return { type: "text", value: match[0] };
        }
        return {
          type: "extension",
          plugin: "skilling-glossary",
          name: "glossaryTerm",
          display: "inline",
          data: {
            matchedText: match[0],
            slug: hit.slug,
            term: hit.term,
            definition: hit.definition,
          },
        };
      },
    }),
    renderers: {
      glossaryTerm: {
        render: ({ node }) => (
          <HoverCard
            hasHoverIndication
            label={node.data.term}
            content={
              <VStack gap={2} maxWidth={320}>
                <Token label="Glossary" color="teal" size="sm" />
                <Heading level={4}>{node.data.term}</Heading>
                <Text type="supporting">{node.data.definition}</Text>
                <Link href={`/kb/entry/${encodeURIComponent(node.data.slug)}`}>
                  Open glossary entry
                </Link>
              </VStack>
            }
          >
            {node.data.matchedText}
          </HoverCard>
        ),
        toText: (node) => node.data.matchedText,
      },
    },
  });
}

export function KbProse({
  markdown,
  glossaryTerms,
  excludeGlossarySlug,
  headingLevelStart = 3,
}: {
  markdown: string;
  glossaryTerms: KbGlossaryItemDto[];
  excludeGlossarySlug?: string;
  headingLevelStart?: 1 | 2 | 3 | 4 | 5 | 6;
}) {
  const plugins = useMemo(() => {
    const plugin = buildGlossaryPlugin(glossaryTerms, excludeGlossarySlug);
    return plugin ? ([plugin] as const) : undefined;
  }, [glossaryTerms, excludeGlossarySlug]);

  if (plugins) {
    return (
      <Markdown headingLevelStart={headingLevelStart} plugins={plugins}>
        {markdown}
      </Markdown>
    );
  }
  return <Markdown headingLevelStart={headingLevelStart}>{markdown}</Markdown>;
}
