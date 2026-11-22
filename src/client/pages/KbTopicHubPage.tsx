import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { BreadcrumbItem, Breadcrumbs } from "@astryxdesign/core/Breadcrumbs";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import {
  Card,
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Section } from "@astryxdesign/core/Section";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@astryxdesign/core/SegmentedControl";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { BookOpenIcon } from "@heroicons/react/24/outline";
import type {
  KbEntrySummaryDto,
  KbEntryType,
  KbTopicHubResponse,
} from "../../shared/contracts.js";
import {
  dismissKbSuggestion,
  generateKbEntry,
  getKbTopicHub,
  planKbEntries,
} from "../api/client.js";
import { GenerateKbEntryDialog } from "../components/kb/GenerateKbEntryDialog.js";
import {
  confidenceColor,
  confidencePercent,
  entryTypeColor,
  entryTypeLabel,
} from "../components/kb/kbUiHelpers.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

const TYPE_GROUP_ORDER: Array<{ type: KbEntryType; heading: string }> = [
  { type: "concept", heading: "Concepts" },
  { type: "task", heading: "Tasks" },
  { type: "reference", heading: "Shared References" },
  { type: "glossary", heading: "Shared Glossary" },
];

export function KbTopicHubPage() {
  const { topicSlug } = useParams<{ topicSlug: string }>();
  const navigate = useNavigate();
  const { refreshAll } = useWorkspace();
  const toast = useToast();

  const [hub, setHub] = useState<KbTopicHubResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"subskill" | "type">("subskill");

  const [isPlanning, setIsPlanning] = useState(false);
  const [planningSubskillId, setPlanningSubskillId] = useState<string | null>(
    null
  );
  const [generatingSuggestionId, setGeneratingSuggestionId] = useState<
    string | null
  >(null);
  const [batchState, setBatchState] = useState<{
    current: number;
    total: number;
    label: string;
  } | null>(null);
  const [generateOpen, setGenerateOpen] = useState(false);

  const loadHub = useCallback(async (slug: string) => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await getKbTopicHub(slug);
      setHub(res);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not load topic KB hub"
      );
      setHub(null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (topicSlug) {
      void loadHub(topicSlug);
    }
  }, [topicSlug, loadHub]);

  async function handlePlan(subskillId?: string) {
    if (!hub || isPlanning) return;
    setIsPlanning(true);
    setPlanningSubskillId(subskillId ?? null);
    try {
      const res = await planKbEntries({
        topicId: hub.topic.id,
        subskillId: subskillId ?? null,
      });
      await Promise.all([loadHub(hub.topic.slug), refreshAll()]);
      toast({
        body:
          res.createdCount > 0
            ? `Added ${res.createdCount} suggested page${res.createdCount === 1 ? "" : "s"}`
            : "No new page gaps found right now",
        uniqueID: "kb-plan-done",
      });
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error ? err.message : "Could not plan missing pages",
        uniqueID: "kb-plan-err",
      });
    } finally {
      setIsPlanning(false);
      setPlanningSubskillId(null);
    }
  }

  async function handleGenerateOne(suggestionId: string) {
    if (!hub || generatingSuggestionId || batchState) return;
    setGeneratingSuggestionId(suggestionId);
    try {
      const created = await generateKbEntry({ suggestionId });
      await Promise.all([loadHub(hub.topic.slug), refreshAll()]);
      toast({
        body: `Published "${created.entry.title}"`,
        endContent: (
          <Button
            label="Open"
            size="sm"
            variant="secondary"
            href={`/kb/entry/${encodeURIComponent(created.entry.slug)}`}
          />
        ),
        uniqueID: `kb-gen-${created.entry.id}`,
      });
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Page generation failed",
        uniqueID: "kb-gen-fail",
      });
    } finally {
      setGeneratingSuggestionId(null);
    }
  }

  async function handleGenerateAll() {
    if (!hub || hub.suggestions.length === 0 || batchState) return;
    const queue = [...hub.suggestions];
    let succeeded = 0;
    try {
      for (let i = 0; i < queue.length; i += 1) {
        const sg = queue[i]!;
        setBatchState({
          current: i + 1,
          total: queue.length,
          label: sg.proposedTitle,
        });
        await generateKbEntry({ suggestionId: sg.id });
        succeeded += 1;
      }
      await Promise.all([loadHub(hub.topic.slug), refreshAll()]);
      toast({
        body: `Published ${succeeded} Knowledgebase page${succeeded === 1 ? "" : "s"}`,
        uniqueID: "kb-batch-done",
      });
    } catch (err) {
      await Promise.all([loadHub(hub.topic.slug), refreshAll()]);
      toast({
        type: "error",
        body:
          err instanceof Error
            ? `Stopped after ${succeeded}/${queue.length}: ${err.message}`
            : "Batch generation interrupted",
        uniqueID: "kb-batch-err",
      });
    } finally {
      setBatchState(null);
    }
  }

  async function handleDismissSuggestion(suggestionId: string) {
    if (!hub) return;
    try {
      await dismissKbSuggestion(suggestionId);
      await Promise.all([loadHub(hub.topic.slug), refreshAll()]);
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error ? err.message : "Could not dismiss suggestion",
        uniqueID: "kb-dismiss-err",
      });
    }
  }

  function renderEntryList(entries: KbEntrySummaryDto[]) {
    return (
      <List hasDividers>
        {entries.map((entry) => (
          <ListItem
            key={entry.id}
            href={`/kb/entry/${encodeURIComponent(entry.slug)}`}
            label={
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Token
                  size="sm"
                  color={entryTypeColor(entry.entryType)}
                  label={entryTypeLabel(entry.entryType, entry.subtype)}
                />
                <Text weight="medium">{entry.title}</Text>
              </HStack>
            }
            description={entry.shortDescription}
            endContent={
              <Token
                size="sm"
                color={confidenceColor(entry.confidence)}
                label={confidencePercent(entry.confidence)}
              />
            }
          />
        ))}
      </List>
    );
  }

  return (
    <>
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider>
            <VStack gap={3}>
              <Breadcrumbs variant="supporting">
                <BreadcrumbItem href="/kb">Knowledgebase</BreadcrumbItem>
                <BreadcrumbItem>
                  {hub?.topic.title ?? topicSlug ?? "Topic"}
                </BreadcrumbItem>
              </Breadcrumbs>

          <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
            <VStack gap={1}>
              <Heading level={1}>{hub?.topic.title ?? "Topic Knowledgebase"}</Heading>
              {hub?.topic.description ? (
                <Text type="supporting" color="secondary">
                  {hub.topic.description}
                </Text>
              ) : null}
            </VStack>

            {hub ? (
              <HStack gap={2} wrap="wrap">
                <Button
                  size="sm"
                  variant="secondary"
                  label="Open in Studio"
                  href={`/learn/${hub.topic.id}`}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  label={
                    isPlanning && !planningSubskillId
                      ? "Planning..."
                      : "Plan Missing Pages"
                  }
                  isDisabled={isPlanning || Boolean(batchState)}
                  onClick={() => void handlePlan()}
                />
                {hub.suggestions.length > 0 ? (
                  <Button
                    size="sm"
                    variant="primary"
                    label={
                      batchState
                        ? `Generating ${batchState.current}/${batchState.total}...`
                        : `Generate All (${hub.suggestions.length})`
                    }
                    isDisabled={Boolean(batchState) || Boolean(generatingSuggestionId)}
                    onClick={() => void handleGenerateAll()}
                  />
                ) : null}
                <Button
                  size="sm"
                  variant={hub.suggestions.length > 0 ? "secondary" : "primary"}
                  label="Generate Page"
                  isDisabled={Boolean(batchState)}
                  onClick={() => setGenerateOpen(true)}
                />
              </HStack>
            ) : null}
          </HStack>

          {batchState ? (
            <ProgressBar
              label={`Generating: ${batchState.label}`}
              value={batchState.current}
              max={batchState.total}
              hasValueLabel
              formatValueLabel={(v, m) => `${v} of ${m}`}
            />
          ) : null}
            </VStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent>
        {isLoading && !hub ? (
          <HStack gap={2} vAlign="center">
            <Spinner size="sm" />
            <Text color="secondary">Loading topic Knowledgebase...</Text>
          </HStack>
        ) : null}

        {error ? (
          <Banner status="error" title="Topic hub unavailable" description={error} />
        ) : null}

        {hub ? (
          <VStack gap={6}>
            {hub.suggestions.length > 0 ? (
              <Section>
                <VStack gap={3}>
                  <HStack gap={2} vAlign="center">
                    <Heading level={2}>Suggested Gaps</Heading>
                    <Badge
                      variant="warning"
                      label={String(hub.suggestions.length)}
                    />
                  </HStack>
                  <List hasDividers>
                    {hub.suggestions.map((sg) => (
                      <ListItem
                        key={sg.id}
                        label={
                          <HStack gap={2} vAlign="center" wrap="wrap">
                            <Token
                              size="sm"
                              color={entryTypeColor(sg.entryType)}
                              label={entryTypeLabel(sg.entryType, sg.subtype)}
                            />
                            <Text weight="medium">{sg.proposedTitle}</Text>
                            {sg.subskillTitle ? (
                              <Token
                                size="sm"
                                color="gray"
                                label={sg.subskillTitle}
                              />
                            ) : null}
                          </HStack>
                        }
                        description={sg.rationale}
                        endContent={
                          <HStack gap={1.5}>
                            <Button
                              size="sm"
                              variant="primary"
                              label={
                                generatingSuggestionId === sg.id
                                  ? "Generating..."
                                  : "Generate"
                              }
                              isDisabled={
                                Boolean(generatingSuggestionId) ||
                                Boolean(batchState)
                              }
                              onClick={() => void handleGenerateOne(sg.id)}
                            />
                            <Button
                              size="sm"
                              variant="secondary"
                              label="Dismiss"
                              isDisabled={
                                Boolean(generatingSuggestionId) ||
                                Boolean(batchState)
                              }
                              onClick={() => void handleDismissSuggestion(sg.id)}
                            />
                          </HStack>
                        }
                      />
                    ))}
                  </List>
                </VStack>
              </Section>
            ) : null}

            <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
              <Heading level={2}>
                {`Pages (${hub.entries.length})`}
              </Heading>
              <SegmentedControl
                label="Group pages"
                size="sm"
                value={viewMode}
                onChange={(v) => setViewMode(v as "subskill" | "type")}
              >
                <SegmentedControlItem value="subskill" label="By Subskill" />
                <SegmentedControlItem value="type" label="By Type" />
              </SegmentedControl>
            </HStack>

            {viewMode === "subskill" ? (
              hub.subskills.length === 0 ? (
                <Card>
                  <EmptyState
                    icon={<Icon icon={BookOpenIcon} size="lg" />}
                    title="No subskills yet"
                    description="Start a diagnostic conversation in Socratic Studio to map out this topic's subskills."
                    actions={
                      <Button
                        label="Open Socratic Studio"
                        variant="primary"
                        href={`/learn/${hub.topic.id}`}
                      />
                    }
                  />
                </Card>
              ) : (
                <VStack gap={4}>
                  {hub.subskills.map((item) => (
                    <Card key={item.subskill.id}>
                      <VStack gap={3}>
                        <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
                          <VStack gap={1}>
                            <HStack gap={2} vAlign="center" wrap="wrap">
                              <Heading level={3}>{item.subskill.title}</Heading>
                              <Token
                                size="sm"
                                color="purple"
                                label={`L${item.subskill.level}/${hub.topic.targetLevel}`}
                              />
                              <Token
                                size="sm"
                                color={item.coverage.hasConcept ? "purple" : "default"}
                                label={
                                  item.coverage.hasConcept
                                    ? "Concept ✓"
                                    : "No Concept"
                                }
                              />
                              <Token
                                size="sm"
                                color={item.coverage.hasTask ? "green" : "default"}
                                label={
                                  item.coverage.hasTask ? "Task ✓" : "No Task"
                                }
                              />
                              <Token
                                size="sm"
                                color="blue"
                                label={`${item.coverage.referenceCount} Ref`}
                              />
                              <Token
                                size="sm"
                                color="teal"
                                label={`${item.coverage.glossaryCount} Glossary`}
                              />
                            </HStack>
                          </VStack>

                          <Button
                            size="sm"
                            variant="secondary"
                            label={
                              isPlanning &&
                              planningSubskillId === item.subskill.id
                                ? "Planning..."
                                : "Plan Subskill"
                            }
                            isDisabled={isPlanning || Boolean(batchState)}
                            onClick={() => void handlePlan(item.subskill.id)}
                          />
                        </HStack>

                        {item.entries.length > 0 ? (
                          renderEntryList(item.entries)
                        ) : (
                          <Text type="supporting" color="secondary">
                            No KB pages linked to this subskill yet.
                          </Text>
                        )}
                      </VStack>
                    </Card>
                  ))}
                </VStack>
              )
            ) : hub.entries.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<Icon icon={BookOpenIcon} size="lg" />}
                  title="No pages generated yet"
                  description='Click "Plan Missing Pages" above to analyze your sessions, or generate a page directly.'
                />
              </Card>
            ) : (
              <VStack gap={5}>
                {TYPE_GROUP_ORDER.map((group) => {
                  const groupEntries = hub.entries.filter(
                    (e) => e.entryType === group.type
                  );
                  if (groupEntries.length === 0) return null;
                  return (
                    <Section key={group.type}>
                      <VStack gap={2}>
                        <Heading level={3}>{group.heading}</Heading>
                        {renderEntryList(groupEntries)}
                      </VStack>
                    </Section>
                  );
                })}
              </VStack>
            )}
          </VStack>
        ) : null}
          </LayoutContent>
        }
      />

      {hub ? (
        <GenerateKbEntryDialog
          isOpen={generateOpen}
          onOpenChange={setGenerateOpen}
          topics={[{ id: hub.topic.id, title: hub.topic.title }]}
          defaultTopicId={hub.topic.id}
          onGenerated={(res) => {
            void refreshAll();
            navigate(`/kb/entry/${encodeURIComponent(res.entry.slug)}`);
          }}
        />
      ) : null}
    </>
  );
}
