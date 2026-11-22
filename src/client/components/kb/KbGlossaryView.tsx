import { Banner } from "@astryxdesign/core/Banner";
import { Heading } from "@astryxdesign/core/Heading";
import { Card, HStack, VStack } from "@astryxdesign/core/Layout";
import { Token } from "@astryxdesign/core/Token";
import type {
  KbGlossaryBody,
  KbGlossaryItemDto,
} from "../../../shared/contracts.js";
import { KbProse } from "./glossaryMarkdownPlugin.js";

export function KbGlossaryView({
  body,
  entrySlug,
  glossaryTerms,
}: {
  body: KbGlossaryBody;
  entrySlug: string;
  glossaryTerms: KbGlossaryItemDto[];
}) {
  return (
    <VStack gap={4}>
      {body.aliases.length > 0 ? (
        <HStack gap={2} vAlign="center" wrap="wrap">
          <TextLabel text="Also known as:" />
          {body.aliases.map((alias) => (
            <Token key={alias} size="sm" color="teal" label={alias} />
          ))}
        </HStack>
      ) : null}

      <Card>
        <VStack gap={2}>
          <Heading level={3}>Definition</Heading>
          <KbProse
            markdown={body.definition}
            glossaryTerms={glossaryTerms}
            excludeGlossarySlug={entrySlug}
          />
        </VStack>
      </Card>

      {body.inContextExample ? (
        <Card>
          <VStack gap={2}>
            <Heading level={3}>In practice</Heading>
            <KbProse
              markdown={body.inContextExample}
              glossaryTerms={glossaryTerms}
              excludeGlossarySlug={entrySlug}
            />
          </VStack>
        </Card>
      ) : null}

      {body.distinctionNote ? (
        <Banner
          status="info"
          title="Key distinction"
          description={
            <KbProse
              markdown={body.distinctionNote}
              glossaryTerms={glossaryTerms}
              excludeGlossarySlug={entrySlug}
            />
          }
          collapsible={false}
        />
      ) : null}
    </VStack>
  );
}

function TextLabel({ text }: { text: string }) {
  return <Heading level={4}>{text}</Heading>;
}
