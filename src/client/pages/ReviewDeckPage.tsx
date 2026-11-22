import { useCallback, useEffect, useMemo, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import {
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  Section,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { proportional, pixel, Table, type TableColumn } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Timestamp } from "@astryxdesign/core/Timestamp";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { RectangleStackIcon } from "@heroicons/react/24/outline";
import type {
  CardType,
  CohortSummary,
  FlashcardDto,
  SubskillKbStatus,
} from "../../shared/contracts.js";
import {
  listCards,
  listCohorts,
  listDueCards,
  planKbEntries,
  updateCard,
} from "../api/client.js";
import { FlashcardEditorDrawer } from "../components/FlashcardEditorDrawer.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

type DeckTab = "due" | "all" | "cohorts";
type CardRow = FlashcardDto & Record<string, unknown>;
type CohortRow = CohortSummary & Record<string, unknown>;

const CARD_TYPE_LABELS: Record<CardType, string> = {
  concept: "Concept",
  why_reasoning: "Why",
  prediction: "Prediction",
  misconception_trap: "Trap",
  practical: "Practical",
};

function kbStatusLabel(status: SubskillKbStatus): string {
  if (status === "migrated") return "In KB";
  if (status === "update_pending") return "Update pending";
  if (status === "ready_to_migrate") return "Ready for KB";
  return "In progress";
}

function kbStatusVariant(
  status: SubskillKbStatus
): "success" | "warning" | "accent" | "neutral" {
  if (status === "migrated") return "success";
  if (status === "update_pending" || status === "ready_to_migrate") {
    return "warning";
  }
  return "neutral";
}

export function ReviewDeckPage() {
  const { refreshAll } = useWorkspace();
  const toast = useToast();

  const [activeTab, setActiveTab] = useState<DeckTab>("due");
  const [dueCards, setDueCards] = useState<FlashcardDto[]>([]);
  const [allCards, setAllCards] = useState<FlashcardDto[]>([]);
  const [cohorts, setCohorts] = useState<CohortSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [topicFilter, setTopicFilter] = useState("all");
  const [stateFilter, setStateFilter] = useState("all");
  const [synthesizingId, setSynthesizingId] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<"create" | "edit">("create");
  const [editingCard, setEditingCard] = useState<FlashcardDto | null>(null);
  const [defaultTopicId, setDefaultTopicId] = useState<string | undefined>();
  const [defaultSubskillId, setDefaultSubskillId] = useState<
    string | undefined
  >();

  const loadDeckData = useCallback(async () => {
    try {
      setError(null);
      const [dueRes, allRes, cohortRes] = await Promise.all([
        listDueCards(),
        listCards({ status: "all" }),
        listCohorts(),
      ]);
      setDueCards(dueRes.cards);
      setAllCards(allRes.cards);
      setCohorts(cohortRes.cohorts);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not load review deck"
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDeckData();
  }, [loadDeckData]);

  const topicFilterOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of cohorts) {
      if (!seen.has(c.topicId)) {
        seen.set(c.topicId, c.topicTitle);
      }
    }
    return [
      { value: "all", label: "All Topics" },
      ...Array.from(seen.entries()).map(([value, label]) => ({
        value,
        label,
      })),
    ];
  }, [cohorts]);

  const filteredCards = useMemo(() => {
    const base = activeTab === "due" ? dueCards : allCards;
    const q = searchQuery.trim().toLowerCase();
    return base.filter((c) => {
      if (topicFilter !== "all" && c.topicId !== topicFilter) return false;
      if (stateFilter === "suspended" && c.status !== "suspended") return false;
      if (
        stateFilter !== "all" &&
        stateFilter !== "suspended" &&
        c.fsrsState !== stateFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        c.front.toLowerCase().includes(q) ||
        c.back.toLowerCase().includes(q) ||
        c.topicTitle.toLowerCase().includes(q) ||
        c.subskillTitle.toLowerCase().includes(q)
      );
    });
  }, [activeTab, dueCards, allCards, topicFilter, stateFilter, searchQuery]);

  const filteredCohorts = useMemo(() => {
    if (topicFilter === "all") return cohorts;
    return cohorts.filter((c) => c.topicId === topicFilter);
  }, [cohorts, topicFilter]);

  function openCreateDrawer(presetTopic?: string, presetSubskill?: string) {
    setEditorMode("create");
    setEditingCard(null);
    setDefaultTopicId(presetTopic);
    setDefaultSubskillId(presetSubskill);
    setEditorOpen(true);
  }

  function openEditDrawer(card: FlashcardDto) {
    setEditorMode("edit");
    setEditingCard(card);
    setDefaultTopicId(card.topicId);
    setDefaultSubskillId(card.subskillId);
    setEditorOpen(true);
  }

  async function handleToggleSuspend(card: FlashcardDto) {
    const nextStatus = card.status === "suspended" ? "active" : "suspended";
    try {
      await updateCard(card.id, { status: nextStatus });
      await Promise.all([loadDeckData(), refreshAll()]);
      toast({
        body:
          nextStatus === "suspended"
            ? "Card suspended from review queue"
            : "Card reactivated in review queue",
        uniqueID: `card-status-${card.id}`,
      });
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error ? err.message : "Could not update card status",
        uniqueID: `card-status-err-${card.id}`,
      });
    }
  }

  async function handlePlanCohortKb(cohort: CohortSummary) {
    setSynthesizingId(cohort.subskillId);
    try {
      const res = await planKbEntries({
        topicId: cohort.topicId,
        subskillId: cohort.subskillId,
      });
      await Promise.all([loadDeckData(), refreshAll()]);
      toast({
        body:
          res.createdCount > 0
            ? `Added ${res.createdCount} KB suggestion${res.createdCount === 1 ? "" : "s"} for "${cohort.subskillTitle}".`
            : `KB plan refreshed for "${cohort.subskillTitle}".`,
        endContent: (
          <Button
            label="Open KB"
            size="sm"
            variant="secondary"
            href={`/kb/topics/${cohort.topicSlug}`}
          />
        ),
        uniqueID: `cohort-plan-${cohort.subskillId}`,
      });
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not plan Knowledgebase pages",
        uniqueID: `cohort-plan-err-${cohort.subskillId}`,
      });
    } finally {
      setSynthesizingId(null);
    }
  }

  const cardColumns: Array<TableColumn<CardRow>> = [
    {
      key: "front",
      header: "Prompt & Type",
      width: proportional(3, { minWidth: 220 }),
      renderCell: (row) => (
        <VStack gap={1}>
          <Text weight="medium">
            {row.front.length > 140
              ? `${row.front.slice(0, 140)}...`
              : row.front}
          </Text>
          <HStack gap={1.5} wrap="wrap">
            <Token
              size="sm"
              color="blue"
              label={CARD_TYPE_LABELS[row.cardType]}
            />
            {row.meetsThreshold ? (
              <Token size="sm" color="green" label="Threshold met" />
            ) : null}
          </HStack>
        </VStack>
      ),
    },
    {
      key: "subskillTitle",
      header: "Subskill Cohort",
      width: proportional(2, { minWidth: 160 }),
      renderCell: (row) => (
        <VStack gap={0.5}>
          <Text weight="medium">{row.subskillTitle}</Text>
          <Text type="supporting" color="secondary">
            {row.topicTitle}
          </Text>
        </VStack>
      ),
    },
    {
      key: "fsrsState",
      header: "State",
      width: pixel(130),
      renderCell: (row) => (
        <HStack gap={1.5} vAlign="center">
          <StatusDot
            variant={
              row.status === "suspended"
                ? "warning"
                : row.meetsThreshold
                  ? "success"
                  : "accent"
            }
            label={row.status === "suspended" ? "Suspended" : row.fsrsState}
          />
          <Text type="supporting">
            {row.status === "suspended" ? "suspended" : row.fsrsState}
          </Text>
        </HStack>
      ),
    },
    {
      key: "stability",
      header: "Stability & Streak",
      width: pixel(145),
      renderCell: (row) => (
        <Text type="supporting">
          {row.stability.toFixed(1)}d · streak {row.consecutiveCorrect}
        </Text>
      ),
    },
    {
      key: "dueAt",
      header: "Due",
      width: pixel(120),
      renderCell: (row) => <Timestamp value={row.dueAt} format="relative" />,
    },
    {
      key: "actions",
      header: "Actions",
      width: pixel(175),
      align: "end",
      renderCell: (row) => (
        <HStack gap={1.5} hAlign="end">
          <Button
            label="Edit"
            variant="secondary"
            size="sm"
            onClick={() => openEditDrawer(row)}
          />
          <Button
            label={row.status === "suspended" ? "Activate" : "Suspend"}
            variant="ghost"
            size="sm"
            onClick={() => void handleToggleSuspend(row)}
          />
        </HStack>
      ),
    },
  ];

  const cohortColumns: Array<TableColumn<CohortRow>> = [
    {
      key: "subskillTitle",
      header: "Subskill & Topic",
      width: proportional(2, { minWidth: 200 }),
      renderCell: (row) => (
        <VStack gap={0.5}>
          <HStack gap={1.5} vAlign="center" wrap="wrap">
            <Text weight="medium">{row.subskillTitle}</Text>
            <Token
              size="sm"
              color="purple"
              label={`L${row.level}/${row.targetLevel}`}
            />
          </HStack>
          <Text type="supporting" color="secondary">
            {row.topicTitle} · {row.turnCount} tutoring turns
          </Text>
        </VStack>
      ),
    },
    {
      key: "passedCards",
      header: "Cohort Retention",
      width: proportional(2, { minWidth: 180 }),
      renderCell: (row) => {
        const pct =
          row.totalActiveCards > 0
            ? Math.round((row.passedCards / row.totalActiveCards) * 100)
            : 0;
        return (
          <ProgressBar
            label={`${row.passedCards}/${row.totalActiveCards} cards at threshold`}
            value={pct}
            max={100}
            hasValueLabel
            variant={
              row.totalActiveCards > 0 &&
              row.passedCards === row.totalActiveCards
                ? "success"
                : "accent"
            }
          />
        );
      },
    },
    {
      key: "kbStatus",
      header: "Knowledgebase Status",
      width: pixel(175),
      renderCell: (row) => (
        <HStack gap={1.5} vAlign="center">
          <StatusDot
            variant={kbStatusVariant(row.kbStatus)}
            label={kbStatusLabel(row.kbStatus)}
          />
          <Text type="supporting">{kbStatusLabel(row.kbStatus)}</Text>
        </HStack>
      ),
    },
    {
      key: "actions",
      header: "Actions",
      width: pixel(270),
      align: "end",
      renderCell: (row) => (
        <HStack gap={1.5} hAlign="end" wrap="wrap">
          {row.canSynthesizeNow && row.kbStatus !== "migrated" ? (
            <Button
              label={
                row.kbStatus === "update_pending"
                  ? "Plan KB Update"
                  : "Plan KB"
              }
              variant="secondary"
              size="sm"
              isLoading={synthesizingId === row.subskillId}
              onClick={() => void handlePlanCohortKb(row)}
            />
          ) : null}
          {row.kbEntryCount > 0 || row.pendingSuggestionCount > 0 ? (
            <Button
              label="Open KB"
              variant="ghost"
              size="sm"
              href={`/kb/topics/${row.topicSlug}`}
            />
          ) : null}
          <Button
            label="+ Card"
            variant="ghost"
            size="sm"
            onClick={() => openCreateDrawer(row.topicId, row.subskillId)}
          />
        </HStack>
      ),
    },
  ];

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
                  <Heading level={1}>Review Deck</Heading>
                  <Text type="supporting" color="secondary">
                    FSRS v4.5 active-recall cards and subskill cohorts linked to
                    your Knowledgebase.
                  </Text>
                </VStack>
              </StackItem>
              <Button
                label="+ New Card"
                variant="secondary"
                isDisabled={cohorts.length === 0}
                tooltip={
                  cohorts.length === 0
                    ? "Start a Socratic Studio topic and map subskills first"
                    : "Create a manual card linked to an existing subskill"
                }
                onClick={() => openCreateDrawer()}
              />
              <Button
                label={`Study Due (${dueCards.length})`}
                variant="primary"
                href="/review/study"
                isDisabled={dueCards.length === 0}
              />
            </HStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={6}>
            <VStack gap={5}>
              {error ? (
                <Banner
                  status="error"
                  collapsible={false}
                  title="Error loading review deck"
                  description={error}
                  endContent={
                    <Button
                      label="Retry"
                      variant="secondary"
                      size="sm"
                      onClick={() => void loadDeckData()}
                    />
                  }
                />
              ) : null}

              <TabList
                value={activeTab}
                onChange={(val) => setActiveTab(val as DeckTab)}
                hasDivider
              >
                <Tab value="due" label={`Due Queue (${dueCards.length})`} />
                <Tab value="all" label={`All Cards (${allCards.length})`} />
                <Tab
                  value="cohorts"
                  label={`Subskill Cohorts (${cohorts.length})`}
                />
              </TabList>

              <HStack gap={3} vAlign="end" wrap="wrap">
                {activeTab !== "cohorts" ? (
                  <StackItem size="fill">
                    <TextInput
                      label="Search flashcards"
                      type="search"
                      placeholder="Filter by front, back, topic, or subskill..."
                      value={searchQuery}
                      onChange={setSearchQuery}
                      hasClear
                      width="100%"
                    />
                  </StackItem>
                ) : null}
                <Selector
                  label="Topic"
                  options={topicFilterOptions}
                  value={topicFilter}
                  onChange={setTopicFilter}
                  width={220}
                />
                {activeTab !== "cohorts" ? (
                  <Selector
                    label="FSRS / Status"
                    options={[
                      { value: "all", label: "All States" },
                      { value: "new", label: "New" },
                      { value: "learning", label: "Learning" },
                      { value: "review", label: "Review" },
                      { value: "relearning", label: "Relearning" },
                      { value: "suspended", label: "Suspended" },
                    ]}
                    value={stateFilter}
                    onChange={setStateFilter}
                    width={180}
                  />
                ) : null}
              </HStack>

              {isLoading ? (
                <Section padding={5}>
                  <Text color="secondary">Loading deck...</Text>
                </Section>
              ) : activeTab === "cohorts" ? (
                filteredCohorts.length === 0 ? (
                  <Section padding={5}>
                    <EmptyState
                      isCompact
                      title="No subskill cohorts yet"
                      description="Open Socratic Studio on a topic to map subskills and start tracking retention."
                      icon={<Icon icon={RectangleStackIcon} size="lg" />}
                      actions={
                        <Button
                          label="Open Socratic Studio"
                          variant="primary"
                          href="/learn"
                        />
                      }
                    />
                  </Section>
                ) : (
                  <Section padding={0}>
                    <Table<CohortRow>
                      data={filteredCohorts as CohortRow[]}
                      columns={cohortColumns}
                      idKey="subskillId"
                      density="balanced"
                      hasHover
                      textOverflow="wrap"
                    />
                  </Section>
                )
              ) : filteredCards.length === 0 ? (
                <Section padding={5}>
                  <EmptyState
                    isCompact
                    title={
                      activeTab === "due"
                        ? "No flashcards due right now"
                        : "No matching flashcards"
                    }
                    description={
                      activeTab === "due"
                        ? "End a Socratic tutoring session to extract new cards, or add a card directly inside any existing subskill."
                        : "Try clearing filters or create a card inside a studied subskill."
                    }
                    icon={<Icon icon={RectangleStackIcon} size="lg" />}
                    actions={
                      <HStack gap={2}>
                        <Button
                          label="Open Socratic Studio"
                          variant="secondary"
                          href="/learn"
                        />
                        {cohorts.length > 0 ? (
                          <Button
                            label="+ New Card"
                            variant="primary"
                            onClick={() => openCreateDrawer()}
                          />
                        ) : null}
                      </HStack>
                    }
                  />
                </Section>
              ) : (
                <Section padding={0}>
                  <Table<CardRow>
                    data={filteredCards as CardRow[]}
                    columns={cardColumns}
                    idKey="id"
                    density="balanced"
                    hasHover
                    textOverflow="wrap"
                  />
                </Section>
              )}
            </VStack>
          </LayoutContent>
        }
      />

      <FlashcardEditorDrawer
        isOpen={editorOpen}
        onOpenChange={setEditorOpen}
        mode={editorMode}
        card={editingCard}
        cohorts={cohorts}
        defaultTopicId={defaultTopicId}
        defaultSubskillId={defaultSubskillId}
        onSaved={async () => {
          await Promise.all([loadDeckData(), refreshAll()]);
        }}
      />
    </>
  );
}
