import { useMemo } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Code } from "@astryxdesign/core/Code";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Layout";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Outline, type OutlineItem } from "@astryxdesign/core/Outline";
import { Section } from "@astryxdesign/core/Section";
import { proportional, Table, type TableColumn } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type {
  KbGlossaryItemDto,
  KbReferenceBody,
  KbRelatedLinkDto,
} from "../../../shared/contracts.js";
import { KbProse } from "./glossaryMarkdownPlugin.js";
import { KbAnnotatedOutputView } from "./KbAnnotatedOutput.js";
import { KbCalloutBanner } from "./KbCalloutBanner.js";

interface OptionRow extends Record<string, unknown> {
  option: string;
  meaning: string;
  example: string;
}

interface LookupRow extends Record<string, unknown> {
  key: string;
  value: string;
  notes: string;
}

interface FieldRow extends Record<string, unknown> {
  field: string;
  meaning: string;
}

interface ExitRow extends Record<string, unknown> {
  code: string;
  meaning: string;
}

interface FileRow extends Record<string, unknown> {
  path: string;
  purpose: string;
}

export function KbReferenceView({
  body,
  confidence,
  glossaryTerms,
  relatedLinks,
}: {
  body: KbReferenceBody;
  confidence: number;
  glossaryTerms: KbGlossaryItemDto[];
  relatedLinks: KbRelatedLinkDto[];
}) {
  const isCompact = useMediaQuery("(max-width: 900px)");

  const outlineItems = useMemo<OutlineItem[]>(() => {
    const items: OutlineItem[] = [{ id: "ref-name", label: "NAME", level: 2 }];
    if (body.synopsis) items.push({ id: "ref-synopsis", label: "SYNOPSIS", level: 2 });
    if (body.configPath || body.reloadCommand) {
      items.push({ id: "ref-config", label: "CONFIGURATION", level: 2 });
    }
    items.push({ id: "ref-description", label: "DESCRIPTION", level: 2 });
    if (body.options.length > 0) {
      items.push({ id: "ref-options", label: "OPTIONS", level: 2 });
    }
    if (body.lookupRows.length > 0) {
      items.push({ id: "ref-lookup", label: "REFERENCE TABLE", level: 2 });
    }
    if (body.examples.length > 0) {
      items.push({ id: "ref-examples", label: "EXAMPLES", level: 2 });
    }
    if (body.outputFields.length > 0) {
      items.push({ id: "ref-output", label: "OUTPUT FIELDS", level: 2 });
    }
    if (body.exitStatus.length > 0) {
      items.push({ id: "ref-exit", label: "EXIT STATUS", level: 2 });
    }
    if (body.files.length > 0) {
      items.push({ id: "ref-files", label: "FILES", level: 2 });
    }
    if (body.gotchas.length > 0) {
      items.push({ id: "ref-gotchas", label: "GOTCHAS", level: 2 });
    }
    if (relatedLinks.length > 0) {
      items.push({ id: "ref-see-also", label: "SEE ALSO", level: 2 });
    }
    return items;
  }, [body, relatedLinks.length]);

  const optionColumns: Array<TableColumn<OptionRow>> = [
    {
      key: "option",
      header: "Option / Directive",
      width: proportional(1, { minWidth: 140 }),
      renderCell: (row) => <Code size="inherit">{row.option}</Code>,
    },
    {
      key: "meaning",
      header: "Meaning",
      width: proportional(2, { minWidth: 180 }),
      renderCell: (row) => <Text>{row.meaning}</Text>,
    },
    {
      key: "example",
      header: "Example",
      width: proportional(1.5, { minWidth: 140 }),
      renderCell: (row) =>
        row.example ? <Code size="inherit">{row.example}</Code> : <Text color="secondary">-</Text>,
    },
  ];

  const lookupHeaders = body.lookupColumns ?? ["Key", "Value", "Notes"];
  const lookupColumns: Array<TableColumn<LookupRow>> = [
    {
      key: "key",
      header: lookupHeaders[0],
      width: proportional(1, { minWidth: 120 }),
      renderCell: (row) => <Code size="inherit">{row.key}</Code>,
    },
    {
      key: "value",
      header: lookupHeaders[1],
      width: proportional(1.5, { minWidth: 160 }),
      renderCell: (row) => <Text>{row.value}</Text>,
    },
    {
      key: "notes",
      header: lookupHeaders[2],
      width: proportional(1.5, { minWidth: 160 }),
      renderCell: (row) => <Text color="secondary">{row.notes || "-"}</Text>,
    },
  ];

  const fieldColumns: Array<TableColumn<FieldRow>> = [
    {
      key: "field",
      header: "Field",
      width: proportional(1, { minWidth: 120 }),
      renderCell: (row) => <Code size="inherit">{row.field}</Code>,
    },
    {
      key: "meaning",
      header: "Meaning",
      width: proportional(2, { minWidth: 200 }),
    },
  ];

  const exitColumns: Array<TableColumn<ExitRow>> = [
    {
      key: "code",
      header: "Code",
      width: proportional(0.5, { minWidth: 70 }),
      renderCell: (row) => <Code size="inherit">{row.code}</Code>,
    },
    {
      key: "meaning",
      header: "Meaning",
      width: proportional(2, { minWidth: 200 }),
    },
  ];

  const fileColumns: Array<TableColumn<FileRow>> = [
    {
      key: "path",
      header: "Path",
      width: proportional(1.5, { minWidth: 160 }),
      renderCell: (row) => <Code size="inherit">{row.path}</Code>,
    },
    {
      key: "purpose",
      header: "Purpose",
      width: proportional(2, { minWidth: 200 }),
    },
  ];

  return (
    <HStack gap={5} vAlign="start">
      {!isCompact ? (
        <StackItem size="static">
          <Outline items={outlineItems} density="compact" />
        </StackItem>
      ) : null}

      <StackItem size="fill">
        <VStack gap={5}>
          {body.verifyCommand || confidence < 0.85 ? (
            <Banner
              status="warning"
              title="Verify flags against your local system"
              description={
                body.verifyCommand
                  ? `Run \`${body.verifyCommand}\` on your target host to confirm flags and defaults match your installed version.`
                  : "Check the installed version on your host before running unfamiliar flags."
              }
              collapsible={false}
            />
          ) : null}

          <Section id="ref-name">
            <VStack gap={1}>
              <Heading level={3}>NAME</Heading>
              <Text>
                <Code size="inherit">
                  {body.manualSection
                    ? `${body.name}(${body.manualSection})`
                    : body.name}
                </Code>
                {` — ${body.summaryLine}`}
              </Text>
            </VStack>
          </Section>

          {body.synopsis ? (
            <Section id="ref-synopsis">
              <VStack gap={2}>
                <Heading level={3}>SYNOPSIS</Heading>
                <CodeBlock
                  code={body.synopsis}
                  language="bash"
                  width="100%"
                  size="sm"
                  hasCopyButton
                  isWrapped
                />
              </VStack>
            </Section>
          ) : null}

          {body.configPath || body.reloadCommand ? (
            <Section id="ref-config">
              <VStack gap={2}>
                <Heading level={3}>CONFIGURATION</Heading>
                <MetadataList>
                  {body.configPath ? (
                    <MetadataListItem label="Path">
                      <Code size="inherit">{body.configPath}</Code>
                    </MetadataListItem>
                  ) : null}
                  {body.reloadCommand ? (
                    <MetadataListItem label="Reload / apply">
                      <Code size="inherit">{body.reloadCommand}</Code>
                    </MetadataListItem>
                  ) : null}
                </MetadataList>
              </VStack>
            </Section>
          ) : null}

          <Section id="ref-description">
            <VStack gap={2}>
              <Heading level={3}>DESCRIPTION</Heading>
              <KbProse markdown={body.description} glossaryTerms={glossaryTerms} />
            </VStack>
          </Section>

          {body.options.length > 0 ? (
            <Section id="ref-options">
              <VStack gap={2}>
                <Heading level={3}>OPTIONS / DIRECTIVES</Heading>
                <Table
                  data={body.options.map((o) => ({
                    option: o.option,
                    meaning: o.meaning,
                    example: o.example ?? "",
                  }))}
                  columns={optionColumns}
                />
              </VStack>
            </Section>
          ) : null}

          {body.lookupRows.length > 0 ? (
            <Section id="ref-lookup">
              <VStack gap={2}>
                <Heading level={3}>REFERENCE TABLE</Heading>
                <Table
                  data={body.lookupRows.map((r) => ({
                    key: r.key,
                    value: r.value,
                    notes: r.notes ?? "",
                  }))}
                  columns={lookupColumns}
                />
              </VStack>
            </Section>
          ) : null}

          {body.examples.length > 0 ? (
            <Section id="ref-examples">
              <VStack gap={3}>
                <Heading level={3}>EXAMPLES</Heading>
                {body.examples.map((ex, idx) => (
                  <VStack key={`${ex.command}-${idx}`} gap={2}>
                    <KbProse
                      markdown={ex.description}
                      glossaryTerms={glossaryTerms}
                    />
                    <CodeBlock
                      code={ex.command}
                      language={ex.language || "bash"}
                      width="100%"
                      size="sm"
                      hasCopyButton
                      isWrapped
                    />
                    {ex.output ? (
                      <KbAnnotatedOutputView output={ex.output} title="Output" />
                    ) : null}
                  </VStack>
                ))}
              </VStack>
            </Section>
          ) : null}

          {body.outputFields.length > 0 ? (
            <Section id="ref-output">
              <VStack gap={2}>
                <Heading level={3}>OUTPUT FIELDS</Heading>
                <Table data={body.outputFields} columns={fieldColumns} />
              </VStack>
            </Section>
          ) : null}

          {body.exitStatus.length > 0 ? (
            <Section id="ref-exit">
              <VStack gap={2}>
                <Heading level={3}>EXIT STATUS</Heading>
                <Table data={body.exitStatus} columns={exitColumns} />
              </VStack>
            </Section>
          ) : null}

          {body.files.length > 0 ? (
            <Section id="ref-files">
              <VStack gap={2}>
                <Heading level={3}>FILES</Heading>
                <Table data={body.files} columns={fileColumns} />
              </VStack>
            </Section>
          ) : null}

          {body.gotchas.length > 0 ? (
            <Section id="ref-gotchas">
              <VStack gap={2}>
                <Heading level={3}>GOTCHAS</Heading>
                {body.gotchas.map((g, idx) => (
                  <KbCalloutBanner key={`${g.title}-${idx}`} callout={g} />
                ))}
              </VStack>
            </Section>
          ) : null}

          {relatedLinks.length > 0 ? (
            <Section id="ref-see-also">
              <VStack gap={2}>
                <Heading level={3}>SEE ALSO</Heading>
                <HStack gap={2} wrap="wrap">
                  {relatedLinks.map((rl) => (
                    <Token
                      key={`${rl.direction}-${rl.relation}-${rl.entry.id}`}
                      color="blue"
                      size="sm"
                      label={rl.entry.title}
                      href={`/kb/entry/${encodeURIComponent(rl.entry.slug)}`}
                    />
                  ))}
                </HStack>
              </VStack>
            </Section>
          ) : null}
        </VStack>
      </StackItem>
    </HStack>
  );
}
