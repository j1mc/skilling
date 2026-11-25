import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import {
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Section } from "@astryxdesign/core/Section";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Timestamp } from "@astryxdesign/core/Timestamp";
import { useToast } from "@astryxdesign/core/Toast";
import {
  AcademicCapIcon,
  BookOpenIcon,
  RectangleStackIcon,
} from "@heroicons/react/24/outline";
import { createTopic } from "../api/client.js";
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

export function DashboardPage() {
  const navigate = useNavigate();
  const { overview, settings, isLoading, error, refreshAll } = useWorkspace();
  const toast = useToast();
  const [newTopicTitle, setNewTopicTitle] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [topicToDelete, setTopicToDelete] = useState<DeleteTopicTarget | null>(
    null
  );

  async function handleQuickCreateTopic() {
    const trimmed = newTopicTitle.trim();
    if (!trimmed) {
      return;
    }
    setIsCreating(true);
    try {
      const { topic } = await createTopic({ title: trimmed, targetLevel: 4 });
      setNewTopicTitle("");
      await refreshAll();
      toast({
        body: `Created topic "${trimmed}"`,
        uniqueID: "topic-created",
      });
      navigate(`/learn/${topic.id}?autostart=1`);
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Could not create topic",
        uniqueID: "topic-create-error",
      });
    } finally {
      setIsCreating(false);
    }
  }

  const topics = overview?.recentTopics ?? [];
  const totalSubskills = topics.reduce((acc, t) => acc + t.subskillCount, 0);
  const masteredSubskills = topics.reduce(
    (acc, t) => acc + t.masteredSubskillCount,
    0
  );
  const masteryPct =
    totalSubskills > 0 ? Math.round((masteredSubskills / totalSubskills) * 100) : 0;

  return (
    <>
      <Layout
      height="fill"
      contentWidth={1200}
      header={
        <LayoutHeader hasDivider>
          <HStack gap={4} vAlign="center" wrap="wrap">
            <StackItem size="fill">
              <VStack gap={1}>
                <Heading level={1}>Today</Heading>
                <Text type="supporting" color="secondary">
                  Socratic mastery, spaced-repetition retention, and living
                  knowledgebase synthesis.
                </Text>
              </VStack>
            </StackItem>
            <Button label="Open Settings" variant="secondary" href="/settings" />
            <Button label="Start Learning" variant="primary" href="/learn" />
          </HStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={6}>
          <VStack gap={6}>
            {error ? (
              <Banner
                status="error"
                collapsible={false}
                title="Error loading workspace"
                description={error}
                endContent={
                  <Button
                    label="Retry"
                    variant="secondary"
                    size="sm"
                    onClick={() => void refreshAll()}
                  />
                }
              />
            ) : null}

            {!isLoading && overview && !overview.llmConfigured ? (
              <Banner
                status="warning"
                collapsible={false}
                title="Warning: AI provider setup needed"
                description={`Active provider "${overview.activeProvider}" (${overview.activeModel}) is not configured yet. ${
                  settings?.cloudMode
                    ? "Select Amazon Bedrock (IAM Role) or configure an SSM-backed provider in Settings."
                    : "Configure Gemini, Anthropic, or a local Ollama endpoint in Settings."
                }`}
                endContent={
                  <Button
                    label="Configure AI"
                    variant="primary"
                    size="sm"
                    href="/settings"
                  />
                }
              />
            ) : null}

            <Grid columns={{ minWidth: 260, max: 3 }} gap={4}>
              <Card padding={5}>
                <VStack gap={4}>
                  <HStack gap={2} vAlign="center">
                    <Icon icon={AcademicCapIcon} size="md" color="accent" />
                    <Heading level={2}>1. Socratic Studio</Heading>
                  </HStack>
                  <Text type="supporting" color="secondary">
                    Guided maieutic sessions with live 0–5 subskill tracking and
                    resumable topic state.
                  </Text>
                  <ProgressBar
                    label="Overall subskill mastery"
                    value={masteryPct}
                    max={100}
                    hasValueLabel
                  />
                  <HStack gap={2} hAlign="between" vAlign="center">
                    <Text type="supporting" color="secondary">
                      {overview?.activeTopicsCount ?? 0} active ·{" "}
                      {overview?.masteredTopicsCount ?? 0} mastered
                    </Text>
                    <Button label="Studio" variant="secondary" size="sm" href="/learn" />
                  </HStack>
                </VStack>
              </Card>

              <Card padding={5}>
                <VStack gap={4}>
                  <HStack gap={2} vAlign="center">
                    <Icon icon={RectangleStackIcon} size="md" color="accent" />
                    <Heading level={2}>2. Spaced Repetition</Heading>
                  </HStack>
                  <Text type="supporting" color="secondary">
                    FSRS v4.5 flashcards extracted from session transcripts and
                    tracked by subskill cohort.
                  </Text>
                  <ProgressBar
                    label="Cohorts ready to graduate"
                    value={overview?.readyCohortsCount ?? 0}
                    max={Math.max(1, totalSubskills)}
                    variant="accent"
                  />
                  <HStack gap={2} hAlign="between" vAlign="center">
                    <Text type="supporting" color="secondary">
                      {overview?.dueCardsCount ?? 0} cards due ·{" "}
                      {overview?.readyCohortsCount ?? 0} cohorts ready
                    </Text>
                    <Button label="Review" variant="secondary" size="sm" href="/review" />
                  </HStack>
                </VStack>
              </Card>

              <Card padding={5}>
                <VStack gap={4}>
                  <HStack gap={2} vAlign="center">
                    <Icon icon={BookOpenIcon} size="md" color="accent" />
                    <Heading level={2}>3. Knowledgebase</Heading>
                  </HStack>
                  <Text type="supporting" color="secondary">
                    Structured Tasks, Concepts, References, and Glossary pages
                    synthesized from your mastery cohorts and session gaps.
                  </Text>
                  <ProgressBar
                    label="Knowledgebase pages"
                    value={overview?.kbEntriesCount ?? 0}
                    max={Math.max(1, overview?.topicsCount ?? 1)}
                    variant="success"
                  />
                  <HStack gap={2} hAlign="between" vAlign="center">
                    <Text type="supporting" color="secondary">
                      {overview?.kbEntriesCount ?? 0} KB pages
                      {overview && overview.pendingKbSuggestionsCount > 0
                        ? ` · ${overview.pendingKbSuggestionsCount} suggested`
                        : ""}
                    </Text>
                    <Button label="Browse KB" variant="secondary" size="sm" href="/kb" />
                  </HStack>
                </VStack>
              </Card>
            </Grid>

            <Section padding={5}>
              <VStack gap={4}>
                <HStack gap={3} vAlign="end" wrap="wrap">
                  <StackItem size="fill">
                    <TextInput
                      label="Quick-create a learning topic"
                      placeholder="e.g., PostgreSQL Query Planner & Indexing"
                      value={newTopicTitle}
                      onChange={setNewTopicTitle}
                      onEnter={() => void handleQuickCreateTopic()}
                      width="100%"
                    />
                  </StackItem>
                  <Button
                    label="Create Topic"
                    variant="primary"
                    isLoading={isCreating}
                    isDisabled={!newTopicTitle.trim()}
                    onClick={() => void handleQuickCreateTopic()}
                  />
                </HStack>

                <Heading level={2}>Topics</Heading>

                {topics.length === 0 ? (
                  <EmptyState
                    isCompact
                    title="No learning topics yet"
                    description="Create a topic above or open Socratic Studio to begin your first diagnostic session."
                    icon={<Icon icon={AcademicCapIcon} size="lg" />}
                    actions={
                      <Button
                        label="Open Socratic Studio"
                        variant="secondary"
                        href="/learn"
                      />
                    }
                  />
                ) : (
                  <List hasDividers edge="outset">
                    {topics.map((topic) => (
                      <ListItem
                        key={topic.id}
                        itemKey={topic.id}
                        label={topic.title}
                        description={`${PHASE_LABELS[topic.tutorPhase] ?? topic.tutorPhase} · ${topic.masteredSubskillCount}/${topic.subskillCount} subskills at target (${topic.targetLevel}/5)`}
                        href={`/learn/${topic.id}`}
                        startContent={
                          <StatusDot
                            variant={
                              topic.tutorPhase === "completed" ? "success" : "accent"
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
          await refreshAll();
        }}
      />
    </>
  );
}
