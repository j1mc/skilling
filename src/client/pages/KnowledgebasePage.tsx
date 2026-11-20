import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { BreadcrumbItem, Breadcrumbs } from "@astryxdesign/core/Breadcrumbs";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import {
  Card,
  HStack,
  Layout,
  LayoutContent,
  LayoutFooter,
  LayoutHeader,
  LayoutPanel,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Markdown } from "@astryxdesign/core/Markdown";
import { Outline, useOutlineFromMarkdown } from "@astryxdesign/core/Outline";
import { Section } from "@astryxdesign/core/Section";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Timestamp } from "@astryxdesign/core/Timestamp";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { TreeList, type TreeListItemData } from "@astryxdesign/core/TreeList";
import { BookOpenIcon } from "@heroicons/react/24/outline";
import type {
  CohortSummary,
  KbArticleDetail,
  KbArticleSummary,
  KbRevisionDto,
  KbSearchHitDto,
} from "../../shared/contracts.js";
import {
  createCustomKbSection,
  deleteKbSection,
  downloadKbExport,
  getKbArticle,
  getKbCatalog,
  listKbRevisions,
  restoreKbRevision,
  synthesizeCohort,
  updateKbOverview,
  updateKbSection,
} from "../api/client.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

const OVERVIEW_NODE = "overview";

export function KnowledgebasePage() {
  const { slug } = useParams<{ slug: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const isNarrow = useMediaQuery("(max-width: 960px)");
  const { refreshAll } = useWorkspace();
  const toast = useToast();

  // Catalog state
  const [searchQuery, setSearchQuery] = useState("");
  const [articles, setArticles] = useState<KbArticleSummary[]>([]);
  const [catalogCohorts, setCatalogCohorts] = useState<CohortSummary[]>([]);
  const [searchHits, setSearchHits] = useState<KbSearchHitDto[]>([]);
  const [isLoadingCatalog, setIsLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  // Article detail state
  const [detail, setDetail] = useState<KbArticleDetail | null>(null);
  const [isLoadingArticle, setIsLoadingArticle] = useState(false);
  const [articleError, setArticleError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string>(OVERVIEW_NODE);

  // Inline editor state
  const [isEditing, setIsEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editPitfalls, setEditPitfalls] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [confirmDeleteCustom, setConfirmDeleteCustom] = useState(false);

  // Custom section form state
  const [isAddingCustom, setIsAddingCustom] = useState(false);
  const [customTitle, setCustomTitle] = useState("");
  const [customBody, setCustomBody] = useState("");
  const [customPitfalls, setCustomPitfalls] = useState("");

  // Revision history modal
  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [revisions, setRevisions] = useState<KbRevisionDto[]>([]);
  const [isLoadingRevisions, setIsLoadingRevisions] = useState(false);

  const [synthesizingId, setSynthesizingId] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  const loadCatalog = useCallback(async (q: string) => {
    try {
      setCatalogError(null);
      const res = await getKbCatalog(q);
      setArticles(res.articles);
      setCatalogCohorts(res.cohorts);
      setSearchHits(res.hits);
    } catch (err) {
      setCatalogError(
        err instanceof Error
          ? err.message
          : "Could not load Knowledgebase catalog"
      );
    } finally {
      setIsLoadingCatalog(false);
    }
  }, []);

  useEffect(() => {
    if (slug) return;
    setIsLoadingCatalog(true);
    const timer = setTimeout(() => {
      void loadCatalog(searchQuery);
    }, searchQuery.trim() ? 180 : 0);
    return () => clearTimeout(timer);
  }, [slug, searchQuery, loadCatalog]);

  const loadArticleDetail = useCallback(async (targetSlug: string) => {
    setIsLoadingArticle(true);
    setArticleError(null);
    try {
      const next = await getKbArticle(targetSlug);
      setDetail(next);
    } catch (err) {
      setArticleError(
        err instanceof Error
          ? err.message
          : "Could not load Knowledgebase article"
      );
      setDetail(null);
    } finally {
      setIsLoadingArticle(false);
    }
  }, []);

  useEffect(() => {
    if (!slug) {
      setDetail(null);
      return;
    }
    setIsEditing(false);
    setIsAddingCustom(false);
    setConfirmDeleteCustom(false);
    const requestedSection = searchParams.get("section");
    setSelectedNodeId(requestedSection || OVERVIEW_NODE);
    void loadArticleDetail(slug);
  }, [slug, searchParams, loadArticleDetail]);

  const activeSection = useMemo(() => {
    if (!detail || selectedNodeId === OVERVIEW_NODE) return null;
    return detail.sections.find((s) => s.id === selectedNodeId) ?? null;
  }, [detail, selectedNodeId]);

  const activeCohortForSelection = useMemo(() => {
    if (!detail) return null;
    if (activeSection?.subskillId) {
      return (
        detail.cohorts.find((c) => c.subskillId === activeSection.subskillId) ??
        null
      );
    }
    if (selectedNodeId.startsWith("cohort:")) {
      const subId = selectedNodeId.slice(7);
      return detail.cohorts.find((c) => c.subskillId === subId) ?? null;
    }
    return null;
  }, [detail, activeSection, selectedNodeId]);

  const activeMarkdown = useMemo(() => {
    if (!detail) return "";
    if (activeSection) {
      return activeSection.bodyMarkdown;
    }
    if (activeCohortForSelection) {
      return `## ${activeCohortForSelection.subskillTitle}\n\nThis subskill currently stands at Level **${activeCohortForSelection.level}/${activeCohortForSelection.targetLevel}** with **${activeCohortForSelection.totalActiveCards}** active flashcards and **${activeCohortForSelection.turnCount}** tutoring turns.\n\nClick **Synthesize Now** above to generate this Knowledgebase section directly from your session transcripts and flashcards, or keep reviewing in the FSRS queue until 100% of the cohort passes threshold.`;
    }
    return (
      detail.article.overviewMarkdown ||
      `_No overview notes yet for **${detail.article.title}**. Click **Edit** above to write an architectural summary or synthesize studied subskills._`
    );
  }, [detail, activeSection, activeCohortForSelection]);

  const outlineItems = useOutlineFromMarkdown(activeMarkdown);

  function selectNode(nodeId: string) {
    setIsEditing(false);
    setIsAddingCustom(false);
    setConfirmDeleteCustom(false);
    setSelectedNodeId(nodeId);
    if (nodeId === OVERVIEW_NODE || nodeId.startsWith("cohort:")) {
      setSearchParams({}, { replace: true });
    } else {
      setSearchParams({ section: nodeId }, { replace: true });
    }
  }

  function startEditing() {
    if (!detail) return;
    setIsAddingCustom(false);
    setConfirmDeleteCustom(false);
    if (activeSection) {
      setEditTitle(activeSection.title);
      setEditBody(activeSection.bodyMarkdown);
      setEditPitfalls(activeSection.pitfallsMarkdown);
      setEditSummary("");
    } else {
      setEditTitle(detail.article.title);
      setEditBody(detail.article.overviewMarkdown);
      setEditPitfalls("");
      setEditSummary("");
    }
    setIsEditing(true);
  }

  async function handleSaveEdit() {
    if (!detail) return;
    setIsSavingEdit(true);
    try {
      if (activeSection) {
        await updateKbSection(activeSection.id, {
          title: editTitle.trim() || activeSection.title,
          bodyMarkdown: editBody,
          pitfallsMarkdown: editPitfalls,
          changeSummary: editSummary.trim() || "Manual section edit",
        });
      } else {
        await updateKbOverview(detail.article.slug, {
          title: editTitle.trim() || detail.article.title,
          overviewMarkdown: editBody,
        });
      }
      setIsEditing(false);
      await Promise.all([loadArticleDetail(detail.article.slug), refreshAll()]);
      toast({
        body: "Saved Knowledgebase changes (protected from AI overwrites)",
        uniqueID: "kb-saved",
      });
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Could not save KB edits",
        uniqueID: "kb-save-error",
      });
    } finally {
      setIsSavingEdit(false);
    }
  }

  async function handleDeleteCustomSection() {
    if (!detail || !activeSection || activeSection.subskillId !== null) return;
    if (!confirmDeleteCustom) {
      setConfirmDeleteCustom(true);
      return;
    }
    setIsSavingEdit(true);
    try {
      await deleteKbSection(activeSection.id);
      setIsEditing(false);
      setConfirmDeleteCustom(false);
      selectNode(OVERVIEW_NODE);
      await Promise.all([loadArticleDetail(detail.article.slug), refreshAll()]);
      toast({
        body: "Custom section deleted",
        uniqueID: "kb-custom-deleted",
      });
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Could not delete section",
        uniqueID: "kb-delete-error",
      });
    } finally {
      setIsSavingEdit(false);
    }
  }

  async function handleCreateCustomSection() {
    if (!detail || !customTitle.trim() || !customBody.trim()) return;
    setIsSavingEdit(true);
    try {
      const res = await createCustomKbSection(detail.article.slug, {
        title: customTitle.trim(),
        bodyMarkdown: customBody.trim(),
        pitfallsMarkdown: customPitfalls.trim(),
      });
      setIsAddingCustom(false);
      setCustomTitle("");
      setCustomBody("");
      setCustomPitfalls("");
      selectNode(res.section.id);
      await Promise.all([loadArticleDetail(detail.article.slug), refreshAll()]);
      toast({
        body: `Created custom section "${res.section.title}"`,
        uniqueID: "kb-custom-created",
      });
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not create custom section",
        uniqueID: "kb-custom-error",
      });
    } finally {
      setIsSavingEdit(false);
    }
  }

  async function handleSynthesize(subskillId: string) {
    setSynthesizingId(subskillId);
    try {
      const res = await synthesizeCohort(subskillId);
      toast({
        body: `Synthesized "${res.section.title}" to Knowledgebase`,
        uniqueID: `kb-synth-${subskillId}`,
      });
      if (slug) {
        selectNode(res.section.id);
        await loadArticleDetail(res.article.slug);
      } else {
        await loadCatalog(searchQuery);
      }
      await refreshAll();
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Synthesis failed",
        uniqueID: `kb-synth-err-${subskillId}`,
      });
    } finally {
      setSynthesizingId(null);
    }
  }

  async function handleOpenRevisions() {
    if (!detail) return;
    setRevisionsOpen(true);
    setIsLoadingRevisions(true);
    try {
      const res = await listKbRevisions(detail.article.slug);
      setRevisions(res.revisions);
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not load revision history",
        uniqueID: "kb-revisions-error",
      });
    } finally {
      setIsLoadingRevisions(false);
    }
  }

  async function handleRestoreRevision(rev: KbRevisionDto) {
    if (!detail) return;
    setIsSavingEdit(true);
    try {
      await restoreKbRevision(detail.article.slug, rev.id);
      setRevisionsOpen(false);
      selectNode(rev.sectionId);
      await loadArticleDetail(detail.article.slug);
      toast({
        body: `Restored "${rev.snapshotTitle}" from revision`,
        uniqueID: "kb-revision-restored",
      });
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error ? err.message : "Could not restore revision",
        uniqueID: "kb-restore-error",
      });
    } finally {
      setIsSavingEdit(false);
    }
  }

  async function handleExport(exportSlug?: string) {
    setIsExporting(true);
    try {
      await downloadKbExport(exportSlug);
      toast({
        body: exportSlug
          ? `Downloaded ${exportSlug}.md`
          : "Downloaded skilling-knowledgebase.zip",
        uniqueID: "kb-export-done",
      });
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Export failed",
        uniqueID: "kb-export-error",
      });
    } finally {
      setIsExporting(false);
    }
  }

  const readyToSynthesizeCohorts = useMemo(
    () =>
      catalogCohorts.filter(
        (c) => c.canSynthesizeNow && c.kbStatus !== "migrated"
      ),
    [catalogCohorts]
  );

  // =========================================================================
  // Catalog Mode (/kb)
  // =========================================================================
  if (!slug) {
    return (
      <Layout
        height="fill"
        contentWidth={1100}
        header={
          <LayoutHeader hasDivider>
            <HStack gap={4} vAlign="center" wrap="wrap">
              <StackItem size="fill">
                <VStack gap={1}>
                  <Heading level={1}>Knowledgebase</Heading>
                  <Text type="supporting" color="secondary">
                    Living topic articles synthesized from graduated cohorts and
                    studied subskills.
                  </Text>
                </VStack>
              </StackItem>
              <Button
                label="Export Vault (.zip)"
                variant="secondary"
                isLoading={isExporting}
                isDisabled={articles.length === 0}
                onClick={() => void handleExport()}
              />
            </HStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={6}>
            <VStack gap={6}>
              {catalogError ? (
                <Banner
                  status="error"
                  collapsible={false}
                  title="Error loading Knowledgebase"
                  description={catalogError}
                />
              ) : null}

              <TextInput
                label="Search across all articles and pitfalls"
                type="search"
                placeholder="Search concepts, commands, invariants, or pitfalls..."
                value={searchQuery}
                onChange={setSearchQuery}
                hasClear
                width="100%"
              />

              {searchQuery.trim() ? (
                <Section padding={5}>
                  <VStack gap={3}>
                    <Heading level={2}>
                      Search Results ({searchHits.length})
                    </Heading>
                    {searchHits.length === 0 ? (
                      <EmptyState
                        isCompact
                        title="No matching sections"
                        description="Try another term or synthesize a studied subskill below."
                      />
                    ) : (
                      <List hasDividers edge="outset">
                        {searchHits.map((hit, idx) => (
                          <ListItem
                            key={`${hit.articleId}-${hit.sectionId ?? "ov"}-${idx}`}
                            itemKey={`${hit.articleId}-${hit.sectionId ?? "ov"}-${idx}`}
                            label={
                              hit.sectionTitle
                                ? `${hit.articleTitle} / ${hit.sectionTitle}`
                                : `${hit.articleTitle} (Overview)`
                            }
                            description={hit.snippet}
                            href={`/kb/${hit.articleSlug}${
                              hit.sectionId ? `?section=${hit.sectionId}` : ""
                            }`}
                          />
                        ))}
                      </List>
                    )}
                  </VStack>
                </Section>
              ) : null}

              <Section padding={5}>
                <VStack gap={4}>
                  <Heading level={2}>Topic Articles</Heading>
                  {isLoadingCatalog ? (
                    <Text color="secondary">Loading articles...</Text>
                  ) : articles.length === 0 ? (
                    <EmptyState
                      isCompact
                      title="No synthesized articles yet"
                      description="Complete FSRS cohort retention checks or click 'Synthesize Now' on any studied subskill below to create your first Knowledgebase article."
                      icon={<Icon icon={BookOpenIcon} size="lg" />}
                      actions={
                        <Button
                          label="Open Socratic Studio"
                          variant="primary"
                          href="/learn"
                        />
                      }
                    />
                  ) : (
                    <List hasDividers edge="outset">
                      {articles.map((article) => (
                        <ListItem
                          key={article.id}
                          itemKey={article.id}
                          label={article.title}
                          description={`${article.sectionCount} section${article.sectionCount === 1 ? "" : "s"} · ${article.migratedSubskillCount}/${article.totalSubskillCount} subskills synthesized`}
                          href={`/kb/${article.slug}`}
                          startContent={
                            <StatusDot
                              variant={
                                article.migratedSubskillCount > 0
                                  ? "success"
                                  : "accent"
                              }
                              label="Knowledgebase article"
                            />
                          }
                          endContent={
                            <HStack gap={2} vAlign="center">
                              <Button
                                label="Export .md"
                                variant="ghost"
                                size="sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  e.preventDefault();
                                  void handleExport(article.slug);
                                }}
                              />
                              <Timestamp
                                value={article.updatedAt}
                                format="relative"
                              />
                            </HStack>
                          }
                        />
                      ))}
                    </List>
                  )}
                </VStack>
              </Section>

              <Section padding={5}>
                <VStack gap={4}>
                  <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
                    <VStack gap={0.5}>
                      <Heading level={2}>
                        Studied Subskills Ready to Synthesize
                      </Heading>
                      <Text type="supporting" color="secondary">
                        Synthesize any studied subskill immediately, or let FSRS
                        graduate cohorts automatically.
                      </Text>
                    </VStack>
                    <Button
                      label="View All Cohorts"
                      variant="ghost"
                      size="sm"
                      href="/review"
                    />
                  </HStack>

                  {readyToSynthesizeCohorts.length === 0 ? (
                    <Text type="supporting" color="secondary">
                      All studied subskills are up to date in the Knowledgebase.
                    </Text>
                  ) : (
                    <List hasDividers edge="outset">
                      {readyToSynthesizeCohorts.map((cohort) => (
                        <ListItem
                          key={cohort.subskillId}
                          itemKey={cohort.subskillId}
                          label={`${cohort.topicTitle} · ${cohort.subskillTitle}`}
                          description={`Level ${cohort.level}/${cohort.targetLevel} · ${cohort.passedCards}/${cohort.totalActiveCards} cards at threshold · ${cohort.kbStatus.replace(/_/g, " ")}`}
                          startContent={
                            <StatusDot
                              variant="warning"
                              label={cohort.kbStatus}
                            />
                          }
                          endContent={
                            <HStack gap={2}>
                              <Button
                                label="Browse Topic"
                                variant="ghost"
                                size="sm"
                                href={`/kb/${cohort.topicSlug}`}
                              />
                              <Button
                                label={
                                  cohort.kbStatus === "update_pending"
                                    ? "Update KB"
                                    : "Synthesize Now"
                                }
                                variant="secondary"
                                size="sm"
                                isLoading={synthesizingId === cohort.subskillId}
                                onClick={() =>
                                  void handleSynthesize(cohort.subskillId)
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
    );
  }

  // =========================================================================
  // Article Detail Mode (/kb/:slug)
  // =========================================================================
  if (isLoadingArticle && !detail) {
    return (
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider>
            <Heading level={1}>Loading Article...</Heading>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={6}>
            <Text color="secondary">Loading Knowledgebase article...</Text>
          </LayoutContent>
        }
      />
    );
  }

  if (articleError || !detail) {
    return (
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider>
            <HStack gap={3} vAlign="center">
              <Heading level={1}>Article Not Found</Heading>
              <Button
                label="All Articles"
                href="/kb"
                variant="secondary"
              />
            </HStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={6}>
            <Banner
              status="error"
              collapsible={false}
              title="Could not open Knowledgebase article"
              description={articleError ?? "Article does not exist."}
            />
          </LayoutContent>
        }
      />
    );
  }

  const subskillSections = detail.sections.filter((s) => s.subskillId !== null);
  const customSections = detail.sections.filter((s) => s.subskillId === null);
  const synthesizedSubIds = new Set(
    subskillSections
      .map((s) => s.subskillId)
      .filter((id): id is string => Boolean(id))
  );
  const pendingCohorts = detail.cohorts.filter(
    (c) => !synthesizedSubIds.has(c.subskillId)
  );

  const treeItems: TreeListItemData[] = [
    {
      id: OVERVIEW_NODE,
      label: "Overview",
      isSelected: selectedNodeId === OVERVIEW_NODE && !isAddingCustom,
      onClick: () => selectNode(OVERVIEW_NODE),
    },
    {
      id: "group-subskills",
      label: "Subskill Sections",
      isExpanded: true,
      children: [
        ...subskillSections.map((sec) => {
          const cohort = sec.subskillId
            ? detail.cohorts.find((c) => c.subskillId === sec.subskillId)
            : undefined;
          return {
            id: sec.id,
            label: sec.title,
            description: sec.userEdited ? "User-edited" : "AI synthesized",
            isSelected: selectedNodeId === sec.id && !isAddingCustom,
            onClick: () => selectNode(sec.id),
            startContent: (
              <StatusDot
                variant={
                  sec.subskillKbStatus === "update_pending"
                    ? "warning"
                    : "success"
                }
                label={sec.subskillKbStatus ?? "migrated"}
              />
            ),
            endContent:
              cohort &&
              cohort.canSynthesizeNow &&
              sec.subskillKbStatus === "update_pending" ? (
                <Button
                  label="Update"
                  size="sm"
                  variant="ghost"
                  isLoading={synthesizingId === cohort.subskillId}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleSynthesize(cohort.subskillId);
                  }}
                />
              ) : undefined,
          };
        }),
        ...pendingCohorts.map((cohort) => ({
          id: `cohort:${cohort.subskillId}`,
          label: cohort.subskillTitle,
          description: cohort.canSynthesizeNow
            ? "Studied — ready to synthesize"
            : `Level ${cohort.level}/${cohort.targetLevel} · in progress`,
          isSelected:
            selectedNodeId === `cohort:${cohort.subskillId}` &&
            !isAddingCustom,
          onClick: () => selectNode(`cohort:${cohort.subskillId}`),
          startContent: (
            <StatusDot
              variant={cohort.canSynthesizeNow ? "accent" : "neutral"}
              label={cohort.kbStatus}
            />
          ),
          endContent: cohort.canSynthesizeNow ? (
            <Button
              label="Synthesize"
              size="sm"
              variant="secondary"
              isLoading={synthesizingId === cohort.subskillId}
              onClick={(e) => {
                e.stopPropagation();
                void handleSynthesize(cohort.subskillId);
              }}
            />
          ) : undefined,
        })),
      ],
    },
    ...(customSections.length > 0
      ? [
          {
            id: "group-custom",
            label: "Custom Sections",
            isExpanded: true,
            children: customSections.map((sec) => ({
              id: sec.id,
              label: sec.title,
              isSelected: selectedNodeId === sec.id && !isAddingCustom,
              onClick: () => selectNode(sec.id),
            })),
          },
        ]
      : []),
  ];

  const sourceCardsForSection = activeSection
    ? detail.sourceCards.filter(
        (c) =>
          activeSection.sourceCardIds.includes(c.id) ||
          (activeSection.subskillId !== null &&
            c.subskillId === activeSection.subskillId)
      )
    : [];

  return (
    <>
      <Layout
        height="fill"
        contentWidth={1280}
        header={
          <LayoutHeader hasDivider>
            <HStack gap={3} vAlign="center" wrap="wrap">
              <StackItem size="fill">
                <VStack gap={1}>
                  <Breadcrumbs>
                    <BreadcrumbItem href="/kb">Knowledgebase</BreadcrumbItem>
                    <BreadcrumbItem
                      onClick={() => selectNode(OVERVIEW_NODE)}
                      isCurrent={
                        selectedNodeId === OVERVIEW_NODE && !isAddingCustom
                      }
                    >
                      {detail.article.title}
                    </BreadcrumbItem>
                    {activeSection ? (
                      <BreadcrumbItem isCurrent>
                        {activeSection.title}
                      </BreadcrumbItem>
                    ) : activeCohortForSelection ? (
                      <BreadcrumbItem isCurrent>
                        {activeCohortForSelection.subskillTitle}
                      </BreadcrumbItem>
                    ) : null}
                  </Breadcrumbs>
                  <Heading level={1}>
                    {activeSection
                      ? activeSection.title
                      : activeCohortForSelection
                        ? activeCohortForSelection.subskillTitle
                        : detail.article.title}
                  </Heading>
                </VStack>
              </StackItem>

              <HStack gap={2} wrap="wrap">
                {activeCohortForSelection &&
                activeCohortForSelection.canSynthesizeNow ? (
                  <Button
                    label={
                      activeSection ? "Re-synthesize Now" : "Synthesize Now"
                    }
                    variant="secondary"
                    size="sm"
                    isLoading={
                      synthesizingId === activeCohortForSelection.subskillId
                    }
                    onClick={() =>
                      void handleSynthesize(
                        activeCohortForSelection.subskillId
                      )
                    }
                  />
                ) : null}
                {!activeCohortForSelection || activeSection ? (
                  <Button
                    label={isEditing ? "Cancel Edit" : "Edit"}
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      isEditing ? setIsEditing(false) : startEditing()
                    }
                  />
                ) : null}
                <Button
                  label="Revisions"
                  variant="secondary"
                  size="sm"
                  isDisabled={!detail.article.id}
                  onClick={() => void handleOpenRevisions()}
                />
                <Button
                  label="Export .md"
                  variant="secondary"
                  size="sm"
                  isLoading={isExporting}
                  isDisabled={!detail.article.id}
                  onClick={() => void handleExport(detail.article.slug)}
                />
                <Button
                  label="Drill in Socratic Studio"
                  variant="primary"
                  size="sm"
                  href={`/learn/${detail.topic.id}`}
                />
              </HStack>
            </HStack>
          </LayoutHeader>
        }
        start={
          isNarrow ? undefined : (
            <LayoutPanel
              hasDivider
              width={290}
              padding={3}
              role="navigation"
              label="Article Sections"
            >
              <VStack gap={3}>
                <HStack gap={2} hAlign="between" vAlign="center">
                  <Button
                    label="All Articles"
                    variant="ghost"
                    size="sm"
                    href="/kb"
                  />
                  <Button
                    label="+ Custom Section"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setIsEditing(false);
                      setIsAddingCustom(true);
                    }}
                  />
                </HStack>
                <Divider />
                <TreeList
                  items={treeItems}
                  variant="lineGuides"
                  density="balanced"
                />
              </VStack>
            </LayoutPanel>
          )
        }
        content={
          <LayoutContent padding={6}>
            <VStack gap={5}>
              {isNarrow ? (
                <HStack gap={2} wrap="wrap">
                  <Button
                    label="All Articles"
                    variant="ghost"
                    size="sm"
                    href="/kb"
                  />
                  <Button
                    label="Overview"
                    variant={
                      selectedNodeId === OVERVIEW_NODE ? "secondary" : "ghost"
                    }
                    size="sm"
                    onClick={() => selectNode(OVERVIEW_NODE)}
                  />
                  {detail.sections.map((sec) => (
                    <Button
                      key={sec.id}
                      label={sec.title}
                      variant={selectedNodeId === sec.id ? "secondary" : "ghost"}
                      size="sm"
                      onClick={() => selectNode(sec.id)}
                    />
                  ))}
                  <Button
                    label="+ Custom Section"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setIsEditing(false);
                      setIsAddingCustom(true);
                    }}
                  />
                </HStack>
              ) : null}

              {isAddingCustom ? (
                <Card padding={5}>
                  <VStack gap={4}>
                    <Heading level={2}>Add Custom Section</Heading>
                    <FormLayout direction="vertical">
                      <TextInput
                        label="Section Title"
                        placeholder="e.g., Production Runbook & Queries"
                        value={customTitle}
                        onChange={setCustomTitle}
                        width="100%"
                        isRequired
                      />
                      <TextArea
                        label="Section Content (Markdown)"
                        rows={10}
                        value={customBody}
                        onChange={setCustomBody}
                        width="100%"
                        isRequired
                      />
                      <TextArea
                        label="Pitfalls & Common Mistakes (optional Markdown)"
                        rows={4}
                        value={customPitfalls}
                        onChange={setCustomPitfalls}
                        width="100%"
                      />
                    </FormLayout>
                    <HStack gap={2} hAlign="end">
                      <Button
                        label="Cancel"
                        variant="ghost"
                        onClick={() => setIsAddingCustom(false)}
                      />
                      <Button
                        label="Create Section"
                        variant="primary"
                        isLoading={isSavingEdit}
                        isDisabled={!customTitle.trim() || !customBody.trim()}
                        onClick={() => void handleCreateCustomSection()}
                      />
                    </HStack>
                  </VStack>
                </Card>
              ) : isEditing ? (
                <Card padding={5}>
                  <VStack gap={4}>
                    <Banner
                      status="info"
                      collapsible={false}
                      title="Manual edits are merge-protected"
                      description="Editing this section marks user_edited = true so future AI syntheses preserve your notes and snapshot a revision first."
                    />
                    <FormLayout direction="vertical">
                      <TextInput
                        label={
                          activeSection ? "Section Title" : "Article Title"
                        }
                        value={editTitle}
                        onChange={setEditTitle}
                        width="100%"
                      />
                      <TextArea
                        label="Markdown Body"
                        rows={12}
                        value={editBody}
                        onChange={setEditBody}
                        width="100%"
                      />
                      {activeSection ? (
                        <>
                          <TextArea
                            label="Pitfalls & Edge Cases (Markdown)"
                            rows={5}
                            value={editPitfalls}
                            onChange={setEditPitfalls}
                            width="100%"
                          />
                          <TextInput
                            label="Revision Note"
                            placeholder="Brief description of what you refined..."
                            value={editSummary}
                            onChange={setEditSummary}
                            width="100%"
                          />
                        </>
                      ) : null}
                    </FormLayout>
                    <HStack gap={2} hAlign="between" wrap="wrap">
                      {activeSection && activeSection.subskillId === null ? (
                        <Button
                          label={
                            confirmDeleteCustom
                              ? "Confirm Delete Section"
                              : "Delete Custom Section"
                          }
                          variant="destructive"
                          isDisabled={isSavingEdit}
                          onClick={() => void handleDeleteCustomSection()}
                        />
                      ) : (
                        <Text type="supporting" color="secondary">
                          Markdown changes take effect immediately.
                        </Text>
                      )}
                      <HStack gap={2}>
                        <Button
                          label="Cancel"
                          variant="secondary"
                          isDisabled={isSavingEdit}
                          onClick={() => setIsEditing(false)}
                        />
                        <Button
                          label="Save Changes"
                          variant="primary"
                          isLoading={isSavingEdit}
                          onClick={() => void handleSaveEdit()}
                        />
                      </HStack>
                    </HStack>
                  </VStack>
                </Card>
              ) : (
                <VStack gap={5}>
                  {activeSection ? (
                    <HStack gap={2} vAlign="center" wrap="wrap">
                      <Token
                        size="sm"
                        color={activeSection.userEdited ? "purple" : "teal"}
                        label={
                          activeSection.userEdited
                            ? "User-edited (merge protected)"
                            : "AI-synthesized"
                        }
                      />
                      <Token
                        size="sm"
                        color="blue"
                        label={`${activeSection.sourceSessionIds.length} source session${activeSection.sourceSessionIds.length === 1 ? "" : "s"}`}
                      />
                      <Token
                        size="sm"
                        color="green"
                        label={`${activeSection.sourceCardIds.length} linked card${activeSection.sourceCardIds.length === 1 ? "" : "s"}`}
                      />
                    </HStack>
                  ) : null}

                  <Markdown contentWidth={720}>{activeMarkdown}</Markdown>

                  {activeSection && activeSection.pitfallsMarkdown.trim() ? (
                    <Banner
                      status="warning"
                      collapsible={false}
                      title="Common Pitfalls & Resolved Misconceptions"
                    >
                      <Markdown contentWidth={720}>
                        {activeSection.pitfallsMarkdown}
                      </Markdown>
                    </Banner>
                  ) : null}

                  {activeSection && sourceCardsForSection.length > 0 ? (
                    <Collapsible
                      trigger={`Graduated Source Flashcards (${sourceCardsForSection.length})`}
                      defaultIsOpen={false}
                    >
                      <List density="compact" hasDividers>
                        {sourceCardsForSection.map((card) => (
                          <ListItem
                            key={card.id}
                            itemKey={card.id}
                            label={card.front}
                            description={card.back}
                          />
                        ))}
                      </List>
                    </Collapsible>
                  ) : null}
                </VStack>
              )}
            </VStack>
          </LayoutContent>
        }
        end={
          !isNarrow && outlineItems.length > 0 && !isEditing && !isAddingCustom ? (
            <LayoutPanel
              hasDivider={false}
              width={220}
              padding={4}
              role="complementary"
              label="On this page"
            >
              <VStack gap={2}>
                <Text type="supporting" color="secondary">
                  On this page
                </Text>
                <Outline
                  items={outlineItems}
                  label="On this page"
                  density="compact"
                />
              </VStack>
            </LayoutPanel>
          ) : undefined
        }
      />

      <Dialog
        isOpen={revisionsOpen}
        onOpenChange={setRevisionsOpen}
        width={680}
        purpose="info"
      >
        <Layout
          header={
            <DialogHeader
              title="Revision History"
              subtitle={detail.article.title}
              onOpenChange={setRevisionsOpen}
              hasDivider
            />
          }
          content={
            <LayoutContent padding={4}>
              {isLoadingRevisions ? (
                <Text color="secondary">Loading revisions...</Text>
              ) : revisions.length === 0 ? (
                <EmptyState
                  isCompact
                  title="No revisions recorded yet"
                  description="Edits and AI re-syntheses automatically store restoreable snapshots here."
                />
              ) : (
                <List hasDividers>
                  {revisions.map((rev) => (
                    <ListItem
                      key={rev.id}
                      itemKey={rev.id}
                      label={`${rev.sectionTitle} — ${rev.changeSummary || rev.triggerType}`}
                      description={
                        <HStack gap={2} vAlign="center" wrap="wrap">
                          <Token
                            size="sm"
                            color="blue"
                            label={rev.triggerType.replace(/_/g, " ")}
                          />
                          <Timestamp value={rev.createdAt} format="relative" />
                        </HStack>
                      }
                      endContent={
                        <Button
                          label="Restore"
                          variant="secondary"
                          size="sm"
                          isLoading={isSavingEdit}
                          onClick={() => void handleRestoreRevision(rev)}
                        />
                      }
                    />
                  ))}
                </List>
              )}
            </LayoutContent>
          }
          footer={
            <LayoutFooter hasDivider>
              <Button
                label="Close"
                variant="secondary"
                onClick={() => setRevisionsOpen(false)}
              />
            </LayoutFooter>
          }
        />
      </Dialog>
    </>
  );
}
