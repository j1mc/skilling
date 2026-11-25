import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { ChatComposer } from "@astryxdesign/core/Chat";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import {
  Card,
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  Section,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Markdown } from "@astryxdesign/core/Markdown";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@astryxdesign/core/SegmentedControl";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Timestamp } from "@astryxdesign/core/Timestamp";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { AcademicCapIcon, SparklesIcon } from "@heroicons/react/24/outline";
import type { LearnIntakeResult, TopicSummary } from "../../shared/contracts.js";
import { listTopics, submitLearnIntake } from "../api/client.js";
import {
  DeleteTopicDialog,
  TopicActionsMenu,
  type DeleteTopicTarget,
} from "../components/DeleteTopicDialog.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

const PHASE_LABELS: Record<string, string> = {
  intent_guard: "Intent check",
  diagnostic: "Diagnostic",
  teaching: "Socratic loop",
  final_assessment: "Final assessment",
  completed: "Mastered",
};

const STARTER_PROMPTS = [
  "PostgreSQL MVCC & Vacuum Internals",
  "Rust Ownership, Borrowing & Lifetimes",
  "Distributed Raft Consensus",
  "What is consistent hashing?",
];

export function LearnLandingPage() {
  const navigate = useNavigate();
  const { refreshAll, refreshVersion } = useWorkspace();
  const toast = useToast();

  const [prompt, setPrompt] = useState("");
  const [targetLevel, setTargetLevel] = useState<"4" | "5">("4");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [quickAnswer, setQuickAnswer] = useState<{
    originalPrompt: string;
    result: LearnIntakeResult;
  } | null>(null);
  const [topics, setTopics] = useState<TopicSummary[]>([]);
  const [isLoadingTopics, setIsLoadingTopics] = useState(true);
  const [intakeError, setIntakeError] = useState<string | null>(null);
  const [topicToDelete, setTopicToDelete] = useState<DeleteTopicTarget | null>(
    null
  );

  const loadTopics = useCallback(async () => {
    setIsLoadingTopics(true);
    try {
      const res = await listTopics();
      setTopics(res.topics);
    } catch {
      // Surface workspace errors globally via Today/Context; keep studio resilient.
    } finally {
      setIsLoadingTopics(false);
    }
  }, []);

  useEffect(() => {
    void loadTopics();
  }, [loadTopics, refreshVersion]);

  async function runIntake(rawText: string, forceCourse = false) {
    const trimmed = rawText.trim();
    if (!trimmed || isSubmitting) {
      return;
    }

    setIsSubmitting(true);
    setIntakeError(null);
    const numericTarget = targetLevel === "5" ? 5 : 4;

    try {
      const result = await submitLearnIntake({
        prompt: trimmed,
        targetLevel: numericTarget,
        forceCourse,
      });

      if (result.mode === "quick_answer") {
        setQuickAnswer({ originalPrompt: trimmed, result });
        setPrompt("");
        return;
      }

      if (result.mode === "topic_created" && result.topic) {
        setQuickAnswer(null);
        setPrompt("");
        await refreshAll();
        const initial = result.initialUserPrompt ?? trimmed;
        navigate(
          `/learn/${result.topic.id}?initialPrompt=${encodeURIComponent(initial)}`
        );
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Could not process learning goal";
      setIntakeError(msg);
      toast({
        type: "error",
        body: msg,
        uniqueID: "learn-intake-error",
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <>
      <Layout
      height="fill"
      contentWidth={960}
      header={
        <LayoutHeader hasDivider>
          <HStack gap={4} vAlign="center" wrap="wrap">
            <StackItem size="fill">
              <VStack gap={1}>
                <Heading level={1}>Socratic Studio</Heading>
                <Text type="supporting" color="secondary">
                  Start with any learning goal, mastery target, or quick concept
                  question.
                </Text>
              </VStack>
            </StackItem>
            <Button label="Browse Review Deck" variant="secondary" href="/review" />
          </HStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={6}>
          <VStack gap={6}>
            <Card padding={6}>
              <VStack gap={4}>
                <HStack gap={4} vAlign="center" wrap="wrap">
                  <StackItem size="fill">
                    <VStack gap={1}>
                      <Heading level={2}>
                        What would you like to learn, master, or explore?
                      </Heading>
                      <Text type="supporting" color="secondary">
                        Direct questions get a concise inline answer with no topic
                        clutter. Broader goals launch a Socratic course with live
                        0–5 subskill tracking.
                      </Text>
                    </VStack>
                  </StackItem>
                  <SegmentedControl
                    label="Target mastery level"
                    value={targetLevel}
                    onChange={(val) =>
                      setTargetLevel(val === "5" ? "5" : "4")
                    }
                  >
                    <SegmentedControlItem value="4" label="4/5 Independent" />
                    <SegmentedControlItem value="5" label="5/5 Full Mastery" />
                  </SegmentedControl>
                </HStack>

                <ChatComposer
                  value={prompt}
                  onChange={setPrompt}
                  onSubmit={(value) => void runIntake(value, false)}
                  isDisabled={isSubmitting}
                  placeholder="e.g., Master PostgreSQL MVCC & VACUUM internals, or ask 'What is consistent hashing?'"
                  footerActions={
                    <HStack gap={1.5} wrap="wrap" vAlign="center">
                      <Icon icon={SparklesIcon} size="sm" color="secondary" />
                      {STARTER_PROMPTS.map((suggestion) => (
                        <Token
                          key={suggestion}
                          size="sm"
                          label={suggestion}
                          isDisabled={isSubmitting}
                          onClick={() => void runIntake(suggestion, false)}
                        />
                      ))}
                    </HStack>
                  }
                />

                {intakeError ? (
                  <Banner
                    status="error"
                    collapsible={false}
                    title="Could not evaluate input"
                    description={intakeError}
                  />
                ) : null}
              </VStack>
            </Card>

            {quickAnswer ? (
              <Card padding={5}>
                <VStack gap={4}>
                  <HStack gap={3} vAlign="center" wrap="wrap">
                    <StackItem size="fill">
                      <VStack gap={1}>
                        <HStack gap={2} vAlign="center" wrap="wrap">
                          <Token
                            size="sm"
                            color="cyan"
                            label="Direct Answer"
                          />
                          <Text type="supporting" color="secondary">
                            No topic created yet
                          </Text>
                        </HStack>
                        <Heading level={3}>{quickAnswer.originalPrompt}</Heading>
                      </VStack>
                    </StackItem>
                    <Button
                      label="Dismiss"
                      variant="ghost"
                      size="sm"
                      onClick={() => setQuickAnswer(null)}
                    />
                    <Button
                      label="Turn into Socratic Topic"
                      variant="primary"
                      size="sm"
                      isLoading={isSubmitting}
                      onClick={() =>
                        void runIntake(quickAnswer.originalPrompt, true)
                      }
                    />
                  </HStack>

                  <Markdown contentWidth="100%">
                    {quickAnswer.result.answerMarkdown ?? ""}
                  </Markdown>
                </VStack>
              </Card>
            ) : null}

            <Section padding={5}>
              <VStack gap={4}>
                <HStack gap={3} vAlign="center" hAlign="between" wrap="wrap">
                  <Heading level={2}>Resume a Topic</Heading>
                  <Text type="supporting" color="secondary">
                    {isLoadingTopics
                      ? "Loading topics..."
                      : `${topics.length} topic${topics.length === 1 ? "" : "s"}`}
                  </Text>
                </HStack>

                {topics.length === 0 ? (
                  <EmptyState
                    isCompact
                    title="No active learning topics yet"
                    description="Enter any subject or skill goal above to kick off your first Socratic diagnostic."
                    icon={<Icon icon={AcademicCapIcon} size="lg" />}
                  />
                ) : (
                  <List hasDividers edge="outset">
                    {topics.map((topic) => (
                      <ListItem
                        key={topic.id}
                        itemKey={topic.id}
                        label={topic.title}
                        description={`${PHASE_LABELS[topic.tutorPhase] ?? topic.tutorPhase} · ${topic.masteredSubskillCount}/${topic.subskillCount} subskills at target (${topic.targetLevel}/5) · ${topic.dueCardCount} due`}
                        href={`/learn/${topic.id}`}
                        startContent={
                          <StatusDot
                            variant={
                              topic.tutorPhase === "completed"
                                ? "success"
                                : "accent"
                            }
                            label={
                              topic.tutorPhase === "completed"
                                ? "Mastered"
                                : "In progress"
                            }
                          />
                        }
                        endContent={
                          <HStack gap={2} vAlign="center">
                            <Timestamp value={topic.updatedAt} format="relative" />
                            <TopicActionsMenu
                              topicSlug={topic.slug}
                              menuLabel={`Topic actions for ${topic.title}`}
                              onDeleteClick={() =>
                                setTopicToDelete({
                                  id: topic.id,
                                  slug: topic.slug,
                                  title: topic.title,
                                  ownedKbEntryCount: topic.ownedKbEntryCount,
                                })
                              }
                            />
                          </HStack>
                        }
                      />
                    ))}
                  </List>
                )}
              </VStack>
            </Section>
          </VStack>
        </LayoutContent>
      }
    />

      <DeleteTopicDialog
        topic={topicToDelete}
        onOpenChange={(open) => {
          if (!open) setTopicToDelete(null);
        }}
        onDeleted={async () => {
          await Promise.all([loadTopics(), refreshAll()]);
        }}
      />
    </>
  );
}
