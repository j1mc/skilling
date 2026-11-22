import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { BreadcrumbItem, Breadcrumbs } from "@astryxdesign/core/Breadcrumbs";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import {
  Card,
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  LayoutPanel,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Section } from "@astryxdesign/core/Section";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Text } from "@astryxdesign/core/Text";
import { Timestamp } from "@astryxdesign/core/Timestamp";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import type {
  KbConceptBody,
  KbEntryPageResponse,
  KbGlossaryBody,
  KbGlossaryItemDto,
  KbLinkRelation,
  KbReferenceBody,
  KbTaskBody,
} from "../../shared/contracts.js";
import {
  deleteKbEntry,
  generateKbEntry,
  getKbEntry,
  listKbGlossary,
} from "../api/client.js";
import { KbConceptView } from "../components/kb/KbConceptView.js";
import { KbGlossaryView } from "../components/kb/KbGlossaryView.js";
import { KbReferenceView } from "../components/kb/KbReferenceView.js";
import { KbTaskView } from "../components/kb/KbTaskView.js";
import {
  confidenceColor,
  confidencePercent,
  entryTypeColor,
  entryTypeLabel,
} from "../components/kb/kbUiHelpers.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

const RELATION_LABELS: Record<KbLinkRelation, string> = {
  see_also: "See also",
  uses: "Uses",
  explains: "Explains",
  defines: "Defines",
};

export function KbEntryPage() {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const isNarrow = useMediaQuery("(max-width: 960px)");
  const { refreshAll } = useWorkspace();
  const toast = useToast();

  const [page, setPage] = useState<KbEntryPageResponse | null>(null);
  const [glossaryTerms, setGlossaryTerms] = useState<KbGlossaryItemDto[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const loadEntry = useCallback(async (targetSlug: string) => {
    setIsLoading(true);
    setError(null);
    setConfirmDelete(false);
    try {
      const [entryRes, glossaryRes] = await Promise.all([
        getKbEntry(targetSlug),
        listKbGlossary().catch(() => ({ items: [] as KbGlossaryItemDto[] })),
      ]);
      setPage(entryRes);
      setGlossaryTerms(glossaryRes.items);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not load Knowledgebase page"
      );
      setPage(null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (slug) {
      void loadEntry(slug);
    }
  }, [slug, loadEntry]);

  async function handleRegenerate() {
    if (!page || isRegenerating) return;
    setIsRegenerating(true);
    try {
      const entry = page.entry;
      const updated = await generateKbEntry({
        entryType: entry.entryType,
        subtype: entry.subtype,
        title: entry.title,
        topicId: entry.topicId ?? page.usedInTopics[0]?.id ?? null,
        subskillIds: entry.subskills.map((s) => s.id),
        targetEntryId: entry.id,
      });
      setPage(updated);
      await refreshAll();
      toast({
        body: `Regenerated "${updated.entry.title}"`,
        uniqueID: `kb-regen-${updated.entry.id}`,
      });
      if (updated.entry.slug !== entry.slug) {
        navigate(`/kb/entry/${encodeURIComponent(updated.entry.slug)}`, {
          replace: true,
        });
      }
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error ? err.message : "Could not regenerate KB page",
        uniqueID: "kb-regen-err",
      });
    } finally {
      setIsRegenerating(false);
    }
  }

  async function handleDelete() {
    if (!page || isDeleting) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setIsDeleting(true);
    try {
      const returnPath = page.entry.topicSlug
        ? `/kb/topics/${encodeURIComponent(page.entry.topicSlug)}`
        : `/kb?type=${encodeURIComponent(page.entry.entryType)}`;
      await deleteKbEntry(page.entry.id);
      await refreshAll();
      toast({
        body: `Deleted "${page.entry.title}"`,
        uniqueID: "kb-deleted",
      });
      navigate(returnPath, { replace: true });
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Could not delete KB page",
        uniqueID: "kb-delete-err",
      });
    } finally {
      setIsDeleting(false);
    }
  }

  function renderSidePanelContent(data: KbEntryPageResponse) {
    const { entry, relatedLinks, usedInTopics } = data;
    const conceptInterviewAngle =
      entry.entryType === "concept"
        ? (entry.body as KbConceptBody).interviewAngle
        : null;

    return (
      <VStack gap={4}>
        <Card>
          <VStack gap={2}>
            <Heading level={3}>Related & Used By</Heading>
            {relatedLinks.length === 0 ? (
              <Text type="supporting" color="secondary">
                No cross-links recorded yet.
              </Text>
            ) : (
              <List hasDividers>
                {relatedLinks.map((rl) => (
                  <ListItem
                    key={`${rl.direction}-${rl.relation}-${rl.entry.id}`}
                    href={`/kb/entry/${encodeURIComponent(rl.entry.slug)}`}
                    label={
                      <HStack gap={1.5} vAlign="center" wrap="wrap">
                        <Token
                          size="sm"
                          color={entryTypeColor(rl.entry.entryType)}
                          label={entryTypeLabel(rl.entry.entryType)}
                        />
                        <Text weight="medium">{rl.entry.title}</Text>
                      </HStack>
                    }
                    description={
                      rl.direction === "incoming"
                        ? `Referenced by (${RELATION_LABELS[rl.relation].toLowerCase()})`
                        : RELATION_LABELS[rl.relation]
                    }
                  />
                ))}
              </List>
            )}
          </VStack>
        </Card>

        {entry.subskills.length > 0 ? (
          <Card>
            <VStack gap={2}>
              <Heading level={3}>Covers Subskills</Heading>
              <HStack gap={1.5} wrap="wrap">
                {entry.subskills.map((s) => (
                  <Token key={s.id} size="sm" color="default" label={s.title} />
                ))}
              </HStack>
            </VStack>
          </Card>
        ) : null}

        {usedInTopics.length > 0 ? (
          <Card>
            <VStack gap={2}>
              <Heading level={3}>Used in Topics</Heading>
              <HStack gap={1.5} wrap="wrap">
                {usedInTopics.map((t) => (
                  <Token
                    key={t.id}
                    size="sm"
                    color="purple"
                    label={t.title}
                    href={`/kb/topics/${encodeURIComponent(t.slug)}`}
                  />
                ))}
              </HStack>
            </VStack>
          </Card>
        ) : null}

        {conceptInterviewAngle ? (
          <Card>
            <VStack gap={2}>
              <Heading level={3}>Interview Angle</Heading>
              <Text type="supporting">{conceptInterviewAngle}</Text>
            </VStack>
          </Card>
        ) : null}
      </VStack>
    );
  }

  function renderMainBody(data: KbEntryPageResponse) {
    const { entry, relatedLinks } = data;
    switch (entry.entryType) {
      case "task":
        return (
          <KbTaskView
            body={entry.body as KbTaskBody}
            glossaryTerms={glossaryTerms}
          />
        );
      case "concept":
        return (
          <KbConceptView
            body={entry.body as KbConceptBody}
            glossaryTerms={glossaryTerms}
          />
        );
      case "reference":
        return (
          <KbReferenceView
            body={entry.body as KbReferenceBody}
            confidence={entry.confidence}
            glossaryTerms={glossaryTerms}
            relatedLinks={relatedLinks}
          />
        );
      case "glossary":
        return (
          <KbGlossaryView
            body={entry.body as KbGlossaryBody}
            entrySlug={entry.slug}
            glossaryTerms={glossaryTerms}
          />
        );
    }
  }

  const parentHref = page?.entry.topicSlug
    ? `/kb/topics/${encodeURIComponent(page.entry.topicSlug)}`
    : page
      ? `/kb?type=${encodeURIComponent(page.entry.entryType)}`
      : "/kb";
  const parentLabel = page?.entry.topicTitle
    ? page.entry.topicTitle
    : page?.entry.entryType === "reference"
      ? "Reference Library"
      : page?.entry.entryType === "glossary"
        ? "Glossary Library"
        : "Library";

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider>
          {page ? (
            <VStack gap={2}>
              <Breadcrumbs variant="supporting">
                <BreadcrumbItem href="/kb">Knowledgebase</BreadcrumbItem>
                <BreadcrumbItem href={parentHref}>{parentLabel}</BreadcrumbItem>
                <BreadcrumbItem>
                  {entryTypeLabel(page.entry.entryType, page.entry.subtype)}
                </BreadcrumbItem>
              </Breadcrumbs>

              <HStack gap={3} hAlign="between" vAlign="start" wrap="wrap">
                <VStack gap={1}>
                  <HStack gap={2} vAlign="center" wrap="wrap">
                    <Token
                      size="sm"
                      color={entryTypeColor(page.entry.entryType)}
                      label={entryTypeLabel(
                        page.entry.entryType,
                        page.entry.subtype
                      )}
                    />
                    {page.entry.appliesTo.map((env) => (
                      <Token key={env} size="sm" color="default" label={env} />
                    ))}
                    <Token
                      size="sm"
                      color={confidenceColor(page.entry.confidence)}
                      label={confidencePercent(page.entry.confidence)}
                    />
                    <Timestamp value={page.entry.updatedAt} />
                  </HStack>

                  <Heading level={1}>{page.entry.title}</Heading>
                  <Text color="secondary">{page.entry.shortDescription}</Text>
                </VStack>

                <HStack gap={2}>
                  <Button
                    size="sm"
                    variant="secondary"
                    label={isRegenerating ? "Regenerating..." : "Regenerate"}
                    isDisabled={isRegenerating || isDeleting}
                    onClick={() => void handleRegenerate()}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    label={
                      isDeleting
                        ? "Deleting..."
                        : confirmDelete
                          ? "Confirm Delete"
                          : "Delete"
                    }
                    isDisabled={isRegenerating || isDeleting}
                    onClick={() => void handleDelete()}
                  />
                </HStack>
              </HStack>
            </VStack>
          ) : (
            <Heading level={1}>Knowledgebase Page</Heading>
          )}
        </LayoutHeader>
      }
      content={
        <LayoutContent>
          {isLoading && !page ? (
            <HStack gap={2} vAlign="center">
              <Spinner size="sm" />
              <Text color="secondary">Loading page...</Text>
            </HStack>
          ) : null}

          {error ? (
            <Banner status="error" title="Could not open page" description={error} />
          ) : null}

          {page ? (
            <VStack gap={5}>
              {renderMainBody(page)}
              {isNarrow ? (
                <Section>
                  <VStack gap={3}>{renderSidePanelContent(page)}</VStack>
                </Section>
              ) : null}
            </VStack>
          ) : null}
        </LayoutContent>
      }
      end={
        page && !isNarrow ? (
          <LayoutPanel
            hasDivider
            width={310}
            role="complementary"
            label="Page details"
          >
            {renderSidePanelContent(page)}
          </LayoutPanel>
        ) : null
      }
    />
  );
}
