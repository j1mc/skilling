import { useCallback, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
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
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Section } from "@astryxdesign/core/Section";
import { Selector, type SelectorOptionType } from "@astryxdesign/core/Selector";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Timestamp } from "@astryxdesign/core/Timestamp";
import { Token } from "@astryxdesign/core/Token";
import { BookOpenIcon } from "@heroicons/react/24/outline";
import type { KbCatalogResponse } from "../../shared/contracts.js";
import { getKbCatalog } from "../api/client.js";
import { GenerateKbEntryDialog } from "../components/kb/GenerateKbEntryDialog.js";
import {
  confidenceColor,
  confidencePercent,
  entryTypeColor,
  entryTypeLabel,
} from "../components/kb/kbUiHelpers.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

const VALID_TYPE_TABS = new Set(["all", "concept", "task", "reference", "glossary"]);

export function KnowledgebasePage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { refreshAll, refreshVersion } = useWorkspace();

  const rawType = searchParams.get("type") ?? "all";
  const activeType = VALID_TYPE_TABS.has(rawType) ? rawType : "all";
  const activeTopicId = searchParams.get("topicId") ?? "";

  const [searchQuery, setSearchQuery] = useState("");
  const [catalog, setCatalog] = useState<KbCatalogResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [generateOpen, setGenerateOpen] = useState(false);

  const loadCatalog = useCallback(
    async (params: { type: string; topicId: string; q: string }) => {
      try {
        setError(null);
        const res = await getKbCatalog({
          type: params.type,
          topicId: params.topicId || undefined,
          q: params.q || undefined,
        });
        setCatalog(res);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Could not load Knowledgebase library"
        );
      } finally {
        setIsLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    setIsLoading(true);
    const timer = setTimeout(() => {
      void loadCatalog({
        type: activeType,
        topicId: activeTopicId,
        q: searchQuery,
      });
    }, searchQuery.trim() ? 180 : 0);
    return () => clearTimeout(timer);
  }, [activeType, activeTopicId, searchQuery, loadCatalog, refreshVersion]);

  function handleTabChange(nextTab: string) {
    const next = new URLSearchParams(searchParams);
    if (nextTab === "all") {
      next.delete("type");
    } else {
      next.set("type", nextTab);
    }
    setSearchParams(next, { replace: true });
  }

  function handleTopicFilterChange(nextTopicId: string) {
    const next = new URLSearchParams(searchParams);
    if (!nextTopicId) {
      next.delete("topicId");
    } else {
      next.set("topicId", nextTopicId);
    }
    setSearchParams(next, { replace: true });
  }

  const topicOptions: SelectorOptionType[] = [
    { value: "", label: "All topics & shared library" },
    ...(catalog?.topics ?? []).map((t) => ({
      value: t.id,
      label: t.title,
    })),
  ];

  const counts = catalog?.countsByType ?? {
    all: 0,
    concept: 0,
    task: 0,
    reference: 0,
    glossary: 0,
  };

  return (
    <>
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider>
            <VStack gap={3}>
              <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
                <VStack gap={1}>
                  <Heading level={1}>Knowledgebase</Heading>
                  <Text type="supporting" color="secondary">
                    Structured Tasks, Concepts, Shared References (man-page style), and Glossary entries.
                  </Text>
                </VStack>
                <Button
                  label="Generate Page"
                  variant="primary"
                  size="sm"
                  onClick={() => setGenerateOpen(true)}
                />
              </HStack>

              <HStack gap={3} vAlign="end" wrap="wrap">
                <StackItem size="fill">
                  <TextInput
                    label="Search"
                    isLabelHidden
                    placeholder="Search pages (use ref:, task:, concept:, or glossary: to narrow)..."
                    value={searchQuery}
                    onChange={setSearchQuery}
                    width="100%"
                  />
                </StackItem>
                {topicOptions.length > 1 ? (
                  <StackItem size="static">
                    <Selector
                      label="Topic filter"
                      isLabelHidden
                      options={topicOptions}
                      value={activeTopicId}
                      onChange={handleTopicFilterChange}
                      width={220}
                    />
                  </StackItem>
                ) : null}
              </HStack>

          <TabList
            value={activeType}
            onChange={handleTabChange}
            aria-label="Filter Knowledgebase by entry type"
            hasDivider
            isFullBleed
          >
            <Tab
              value="all"
              label="All"
              endContent={<Badge label={String(counts.all)} />}
            />
            <Tab
              value="concept"
              label="Concepts"
              endContent={<Badge label={String(counts.concept)} />}
            />
            <Tab
              value="task"
              label="Tasks"
              endContent={<Badge label={String(counts.task)} />}
            />
            <Tab
              value="reference"
              label="Reference"
              endContent={<Badge label={String(counts.reference)} />}
            />
            <Tab
              value="glossary"
              label="Glossary"
              endContent={<Badge label={String(counts.glossary)} />}
            />
          </TabList>
            </VStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent>
        <VStack gap={5}>
          {error ? (
            <Banner status="error" title="Could not load Knowledgebase" description={error} />
          ) : null}

          {isLoading && !catalog ? (
            <HStack gap={2} vAlign="center">
              <Spinner size="sm" />
              <Text color="secondary">Loading Knowledgebase...</Text>
            </HStack>
          ) : null}

          {searchQuery.trim() && catalog ? (
            <Section>
              <VStack gap={3}>
                <HStack gap={2} hAlign="between" vAlign="center">
                  <Heading level={2}>
                    {`Search Results (${catalog.hits.length})`}
                  </Heading>
                  <Button
                    size="sm"
                    variant="secondary"
                    label="Clear"
                    onClick={() => setSearchQuery("")}
                  />
                </HStack>

                {catalog.hits.length === 0 ? (
                  <EmptyState
                    icon={<Icon icon={BookOpenIcon} size="lg" />}
                    title="No matching pages"
                    description="Try another keyword, or generate a new Reference or Concept page directly."
                  />
                ) : (
                  <List hasDividers>
                    {catalog.hits.map((hit) => (
                      <ListItem
                        key={hit.entryId}
                        href={`/kb/entry/${encodeURIComponent(hit.slug)}`}
                        label={
                          <HStack gap={2} vAlign="center" wrap="wrap">
                            <Token
                              size="sm"
                              color={entryTypeColor(hit.entryType)}
                              label={entryTypeLabel(hit.entryType, hit.subtype)}
                            />
                            <Text weight="medium">{hit.title}</Text>
                          </HStack>
                        }
                        description={hit.shortDescription || hit.snippet}
                        endContent={
                          <Token
                            size="sm"
                            color="gray"
                            label={
                              hit.topicTitle ??
                              (hit.entryType === "reference" ||
                              hit.entryType === "glossary"
                                ? "Shared library"
                                : "Library")
                            }
                          />
                        }
                      />
                    ))}
                  </List>
                )}
              </VStack>
            </Section>
          ) : null}

          {!searchQuery.trim() && catalog && catalog.topics.length > 0 && !activeTopicId ? (
            <Section>
              <VStack gap={2}>
                <Heading level={2}>Study Topic Hubs</Heading>
                <List hasDividers>
                  {catalog.topics.map((t) => (
                    <ListItem
                      key={t.id}
                      href={`/kb/topics/${encodeURIComponent(t.slug)}`}
                      label={t.title}
                      description={`${t.entryCount} KB page${t.entryCount === 1 ? "" : "s"} · ${t.subskillCount} subskills`}
                      endContent={
                        t.pendingSuggestionCount > 0 ? (
                          <HStack gap={1.5} vAlign="center">
                            <Text type="supporting" color="secondary">
                              Suggested gaps
                            </Text>
                            <Badge
                              variant="warning"
                              label={String(t.pendingSuggestionCount)}
                            />
                          </HStack>
                        ) : undefined
                      }
                    />
                  ))}
                </List>
              </VStack>
            </Section>
          ) : null}

          {!searchQuery.trim() && catalog ? (
            <Section>
              <VStack gap={3}>
                <Heading level={2}>
                  {activeType === "all"
                    ? "All Pages"
                    : `${entryTypeLabel(activeType as KbCatalogResponse["entries"][number]["entryType"])} Pages`}
                </Heading>

                {catalog.entries.length === 0 ? (
                  <Card>
                    <EmptyState
                      icon={<Icon icon={BookOpenIcon} size="lg" />}
                      title="No Knowledgebase pages yet"
                      description="Study in Socratic Studio to get suggested page gaps, or open any Study Topic Hub to plan and generate Tasks, Concepts, References, and Glossary terms."
                      actions={
                        <HStack gap={2}>
                          <Button
                            label="Generate Page"
                            variant="primary"
                            onClick={() => setGenerateOpen(true)}
                          />
                          {catalog.topics[0] ? (
                            <Button
                              label={`Open ${catalog.topics[0].title} Hub`}
                              variant="secondary"
                              href={`/kb/topics/${encodeURIComponent(catalog.topics[0].slug)}`}
                            />
                          ) : null}
                        </HStack>
                      }
                    />
                  </Card>
                ) : (
                  <List hasDividers>
                    {catalog.entries.map((entry) => (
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
                        description={
                          <VStack gap={1}>
                            <Text type="supporting" color="secondary">
                              {entry.shortDescription}
                            </Text>
                            <HStack gap={1.5} wrap="wrap" vAlign="center">
                              {entry.topicTitle ? (
                                <Token
                                  size="sm"
                                  color="gray"
                                  label={entry.topicTitle}
                                />
                              ) : (
                                <Token
                                  size="sm"
                                  color="blue"
                                  label={
                                    entry.entryType === "reference" ||
                                    entry.entryType === "glossary"
                                      ? "Shared library"
                                      : "Library"
                                  }
                                />
                              )}
                              {entry.appliesTo.slice(0, 3).map((env) => (
                                <Token
                                  key={env}
                                  size="sm"
                                  color="default"
                                  label={env}
                                />
                              ))}
                              <Token
                                size="sm"
                                color={confidenceColor(entry.confidence)}
                                label={confidencePercent(entry.confidence)}
                              />
                              <Timestamp value={entry.updatedAt} />
                            </HStack>
                          </VStack>
                        }
                      />
                    ))}
                  </List>
                )}
              </VStack>
            </Section>
          ) : null}
        </VStack>
          </LayoutContent>
        }
      />

      <GenerateKbEntryDialog
        isOpen={generateOpen}
        onOpenChange={setGenerateOpen}
        topics={catalog?.topics ?? []}
        defaultTopicId={activeTopicId || undefined}
        onGenerated={(res) => {
          void refreshAll();
          navigate(`/kb/entry/${encodeURIComponent(res.entry.slug)}`);
        }}
      />
    </>
  );
}
