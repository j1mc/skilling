import { useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Heading } from "@astryxdesign/core/Heading";
import { Card, HStack, StackItem, VStack } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Section } from "@astryxdesign/core/Section";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type { KbGlossaryItemDto, KbTaskBody } from "../../../shared/contracts.js";
import { KbProse } from "./glossaryMarkdownPlugin.js";
import { KbAnnotatedOutputView } from "./KbAnnotatedOutput.js";
import { KbCalloutBanner } from "./KbCalloutBanner.js";

export function KbTaskView({
  body,
  glossaryTerms,
}: {
  body: KbTaskBody;
  glossaryTerms: KbGlossaryItemDto[];
}) {
  const [checkedSteps, setCheckedSteps] = useState<Set<number>>(() => new Set());
  const [openSteps, setOpenSteps] = useState<Set<number>>(() => {
    const first = body.steps[0]?.stepNumber;
    return first ? new Set([first]) : new Set();
  });

  function toggleStepChecked(stepNumber: number, checked: boolean) {
    setCheckedSteps((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(stepNumber);
      } else {
        next.delete(stepNumber);
      }
      return next;
    });
  }

  function toggleStepOpen(stepNumber: number, isOpen: boolean) {
    setOpenSteps((prev) => {
      const next = new Set(prev);
      if (isOpen) {
        next.add(stepNumber);
      } else {
        next.delete(stepNumber);
      }
      return next;
    });
  }

  function jumpToStep(stepNumber: number) {
    setOpenSteps((prev) => {
      const next = new Set(prev);
      next.add(stepNumber);
      return next;
    });
    const target = document.getElementById(`task-step-${stepNumber}`);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const completedCount = checkedSteps.size;

  return (
    <VStack gap={5}>
      {body.callouts.map((c, idx) => (
        <KbCalloutBanner key={`${c.title}-${idx}`} callout={c} />
      ))}

      <Card>
        <VStack gap={3}>
          <VStack gap={1}>
            <Heading level={3}>Scenario</Heading>
            <KbProse markdown={body.scenario} glossaryTerms={glossaryTerms} />
          </VStack>
          <VStack gap={1}>
            <Heading level={3}>Done when</Heading>
            <KbProse markdown={body.doneWhen} glossaryTerms={glossaryTerms} />
          </VStack>
          {body.prerequisites.length > 0 ? (
            <VStack gap={1}>
              <Heading level={3}>Before you start</Heading>
              <List listStyle="disc">
                {body.prerequisites.map((pre, idx) => (
                  <ListItem key={`${pre}-${idx}`} label={pre} />
                ))}
              </List>
            </VStack>
          ) : null}
        </VStack>
      </Card>

      <Section>
        <VStack gap={3}>
          <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
            <Heading level={2}>Steps</Heading>
            <Token
              size="sm"
              color={completedCount === body.steps.length ? "green" : "gray"}
              label={`${completedCount} of ${body.steps.length} complete`}
            />
          </HStack>

          <ProgressBar
            label="Task step completion"
            value={completedCount}
            max={body.steps.length}
            hasValueLabel
            formatValueLabel={(val, max) => `${val} of ${max} steps`}
            variant={completedCount === body.steps.length ? "success" : "accent"}
          />

          <VStack gap={2}>
            {body.steps.map((step) => {
              const isChecked = checkedSteps.has(step.stepNumber);
              const isOpen = openSteps.has(step.stepNumber);
              return (
                <Card key={step.stepNumber} id={`task-step-${step.stepNumber}`}>
                  <HStack gap={3} vAlign="start">
                    <CheckboxInput
                      label={`Mark step ${step.stepNumber} complete: ${step.title}`}
                      isLabelHidden
                      value={isChecked}
                      onChange={(checked) =>
                        toggleStepChecked(step.stepNumber, checked)
                      }
                    />
                    <StackItem size="fill">
                      <Collapsible
                        isOpen={isOpen}
                        onOpenChange={(open) =>
                          toggleStepOpen(step.stepNumber, open)
                        }
                        trigger={
                          <Text weight="medium">
                            {`Step ${step.stepNumber}: ${step.title}`}
                          </Text>
                        }
                      >
                        <VStack gap={3}>
                          <KbProse
                            markdown={step.instruction}
                            glossaryTerms={glossaryTerms}
                          />

                          {step.callout ? (
                            <KbCalloutBanner callout={step.callout} />
                          ) : null}

                          {step.command ? (
                            <CodeBlock
                              code={step.command}
                              language={step.commandLanguage || "bash"}
                              width="100%"
                              size="sm"
                              hasCopyButton
                              isWrapped
                            />
                          ) : null}

                          {step.expectedOutput ? (
                            <KbAnnotatedOutputView output={step.expectedOutput} />
                          ) : null}

                          {step.branches.map((br, brIdx) => (
                            <Banner
                              key={`${br.ifYouSee}-${brIdx}`}
                              status="warning"
                              title={`If you see: ${br.ifYouSee}`}
                              description={br.action}
                              collapsible={false}
                              endContent={
                                br.goToStep ? (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    label={`Go to step ${br.goToStep}`}
                                    onClick={() => jumpToStep(br.goToStep!)}
                                  />
                                ) : undefined
                              }
                            />
                          ))}
                        </VStack>
                      </Collapsible>
                    </StackItem>
                  </HStack>
                </Card>
              );
            })}
          </VStack>
        </VStack>
      </Section>

      <Card>
        <VStack gap={3}>
          <Heading level={3}>Verify the fix</Heading>
          <KbProse
            markdown={body.verify.description}
            glossaryTerms={glossaryTerms}
          />
          {body.verify.command ? (
            <CodeBlock
              code={body.verify.command}
              language="bash"
              width="100%"
              size="sm"
              hasCopyButton
              isWrapped
            />
          ) : null}
          {body.verify.expectedOutput ? (
            <KbAnnotatedOutputView
              output={body.verify.expectedOutput}
              title="Verified output"
            />
          ) : null}
        </VStack>
      </Card>

      <Banner
        status="info"
        title="Why this worked"
        description={
          <KbProse markdown={body.whyItWorked} glossaryTerms={glossaryTerms} />
        }
        collapsible={false}
      />

      {body.variations.length > 0 ? (
        <Section>
          <VStack gap={2}>
            <Heading level={3}>Other causes & variations</Heading>
            <List>
              {body.variations.map((v, idx) => (
                <ListItem
                  key={`${v.symptom}-${idx}`}
                  label={v.symptom}
                  description={v.causeAndFix}
                />
              ))}
            </List>
          </VStack>
        </Section>
      ) : null}
    </VStack>
  );
}
