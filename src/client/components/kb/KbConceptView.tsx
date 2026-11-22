import { useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { Card, HStack, StackItem, VStack } from "@astryxdesign/core/Layout";
import { Section } from "@astryxdesign/core/Section";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type {
  KbConceptBody,
  KbGlossaryItemDto,
} from "../../../shared/contracts.js";
import { KbProse } from "./glossaryMarkdownPlugin.js";
import { KbCalloutBanner } from "./KbCalloutBanner.js";

export function KbConceptView({
  body,
  glossaryTerms,
}: {
  body: KbConceptBody;
  glossaryTerms: KbGlossaryItemDto[];
}) {
  const [revealedAnswers, setRevealedAnswers] = useState<Set<number>>(
    () => new Set()
  );

  function toggleReveal(index: number) {
    setRevealedAnswers((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }

  return (
    <VStack gap={5}>
      <Banner
        status="info"
        title="In one sentence"
        description={
          <KbProse markdown={body.oneSentence} glossaryTerms={glossaryTerms} />
        }
        collapsible={false}
      />

      {body.callouts.map((c, idx) => (
        <KbCalloutBanner key={`${c.title}-${idx}`} callout={c} />
      ))}

      <Card>
        <VStack gap={2}>
          <Heading level={3}>Mental model</Heading>
          <KbProse markdown={body.mentalModel} glossaryTerms={glossaryTerms} />
        </VStack>
      </Card>

      <Section>
        <VStack gap={3}>
          <Heading level={2}>How it actually works</Heading>
          <KbProse
            markdown={body.howItWorksMarkdown}
            glossaryTerms={glossaryTerms}
          />
        </VStack>
      </Section>

      {body.flowSteps.length > 0 ? (
        <Section>
          <VStack gap={2}>
            <Heading level={3}>Decision & execution flow</Heading>
            <VStack gap={2}>
              {body.flowSteps.map((step, idx) => (
                <Card key={`${step.stage}-${idx}`}>
                  <HStack gap={3} vAlign="start" wrap="wrap">
                    <Token
                      size="sm"
                      color="purple"
                      label={`${idx + 1}. ${step.stage}`}
                    />
                    <StackItem size="fill">
                      <VStack gap={1}>
                        <KbProse
                          markdown={step.detail}
                          glossaryTerms={glossaryTerms}
                        />
                        {step.branch ? (
                          <Text type="supporting" color="secondary">
                            {`Branch: ${step.branch}`}
                          </Text>
                        ) : null}
                      </VStack>
                    </StackItem>
                  </HStack>
                </Card>
              ))}
            </VStack>
          </VStack>
        </Section>
      ) : null}

      {body.misconceptions.length > 0 ? (
        <Section>
          <VStack gap={3}>
            <Heading level={2}>Common misconceptions</Heading>
            <VStack gap={2}>
              {body.misconceptions.map((item, idx) => (
                <Card key={`${item.wrongBelief}-${idx}`}>
                  <VStack gap={2}>
                    <HStack gap={2} vAlign="center" wrap="wrap">
                      <Token size="sm" color="red" label="Mistake" />
                      {item.fromYourSessions ? (
                        <Token
                          size="sm"
                          color="orange"
                          label="From your sessions"
                        />
                      ) : null}
                      <Text weight="medium">{item.wrongBelief}</Text>
                    </HStack>
                    <Divider />
                    <HStack gap={2} vAlign="start">
                      <Token size="sm" color="green" label="Reality" />
                      <StackItem size="fill">
                        <KbProse
                          markdown={item.reality}
                          glossaryTerms={glossaryTerms}
                        />
                      </StackItem>
                    </HStack>
                  </VStack>
                </Card>
              ))}
            </VStack>
          </VStack>
        </Section>
      ) : null}

      <Section>
        <VStack gap={2}>
          <Heading level={3}>Why it matters</Heading>
          <KbProse markdown={body.whyItMatters} glossaryTerms={glossaryTerms} />
        </VStack>
      </Section>

      {body.checkYourself.length > 0 ? (
        <Section>
          <VStack gap={3}>
            <Heading level={2}>Check yourself</Heading>
            <VStack gap={2}>
              {body.checkYourself.map((item, idx) => {
                const open = revealedAnswers.has(idx);
                return (
                  <Card key={`${item.question}-${idx}`}>
                    <VStack gap={2}>
                      <HStack gap={2} hAlign="between" vAlign="start">
                        <StackItem size="fill">
                          <Text weight="medium">{item.question}</Text>
                        </StackItem>
                        <Button
                          size="sm"
                          variant="secondary"
                          label={open ? "Hide answer" : "Reveal answer"}
                          onClick={() => toggleReveal(idx)}
                        />
                      </HStack>
                      {open ? (
                        <>
                          <Divider />
                          <KbProse
                            markdown={item.answer}
                            glossaryTerms={glossaryTerms}
                          />
                        </>
                      ) : null}
                    </VStack>
                  </Card>
                );
              })}
            </VStack>
          </VStack>
        </Section>
      ) : null}
    </VStack>
  );
}
