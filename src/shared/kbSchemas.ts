import * as z from "zod";

export const KbEntryTypeSchema = z.enum([
  "task",
  "concept",
  "reference",
  "glossary",
]);
export type KbEntryType = z.infer<typeof KbEntryTypeSchema>;

export const KbTaskSubtypeSchema = z.enum(["troubleshooting", "procedure"]);
export type KbTaskSubtype = z.infer<typeof KbTaskSubtypeSchema>;

export const KbReferenceSubtypeSchema = z.enum([
  "command",
  "config_file",
  "lookup_table",
]);
export type KbReferenceSubtype = z.infer<typeof KbReferenceSubtypeSchema>;

export const KbEntrySubtypeSchema = z.enum([
  "troubleshooting",
  "procedure",
  "command",
  "config_file",
  "lookup_table",
]);
export type KbEntrySubtype = z.infer<typeof KbEntrySubtypeSchema>;

export const KbEntryStatusSchema = z.enum(["draft", "published"]);
export type KbEntryStatus = z.infer<typeof KbEntryStatusSchema>;

export const KbLinkRelationSchema = z.enum([
  "see_also",
  "uses",
  "explains",
  "defines",
]);
export type KbLinkRelation = z.infer<typeof KbLinkRelationSchema>;

export const KbSuggestionStatusSchema = z.enum([
  "pending",
  "generated",
  "dismissed",
]);
export type KbSuggestionStatus = z.infer<typeof KbSuggestionStatusSchema>;

export const KbCalloutSeveritySchema = z.enum([
  "note",
  "important",
  "warning",
  "caution",
]);
export type KbCalloutSeverity = z.infer<typeof KbCalloutSeveritySchema>;

export const KbCalloutSchema = z.object({
  severity: KbCalloutSeveritySchema,
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(2000),
});
export type KbCallout = z.infer<typeof KbCalloutSchema>;

export const KbOutputAnnotationSchema = z.object({
  marker: z.number().int().min(1).max(20),
  token: z.string().trim().min(1).max(120),
  explanation: z.string().trim().min(1).max(500),
});
export type KbOutputAnnotation = z.infer<typeof KbOutputAnnotationSchema>;

export const KbAnnotatedOutputSchema = z.object({
  text: z.string().min(1).max(4000),
  annotations: z.array(KbOutputAnnotationSchema).default([]),
});
export type KbAnnotatedOutput = z.infer<typeof KbAnnotatedOutputSchema>;

export const KbTaskStepBranchSchema = z.object({
  ifYouSee: z.string().trim().min(1).max(400),
  action: z.string().trim().min(1).max(600),
  goToStep: z.number().int().min(1).max(20).nullable().optional(),
});

export const KbTaskStepSchema = z.object({
  stepNumber: z.number().int().min(1).max(20),
  title: z.string().trim().min(1).max(200),
  instruction: z.string().trim().min(1).max(4000),
  command: z.string().max(2000).nullable().optional(),
  commandLanguage: z.string().max(40).nullable().optional(),
  expectedOutput: KbAnnotatedOutputSchema.nullable().optional(),
  branches: z.array(KbTaskStepBranchSchema).default([]),
  callout: KbCalloutSchema.nullable().optional(),
});

export const KbTaskBodySchema = z.object({
  scenario: z.string().trim().min(1).max(2000),
  doneWhen: z.string().trim().min(1).max(1000),
  prerequisites: z.array(z.string().trim().min(1).max(300)).default([]),
  callouts: z.array(KbCalloutSchema).default([]),
  steps: z.array(KbTaskStepSchema).min(1).max(20),
  verify: z.object({
    description: z.string().trim().min(1).max(1500),
    command: z.string().max(1000).nullable().optional(),
    expectedOutput: KbAnnotatedOutputSchema.nullable().optional(),
  }),
  whyItWorked: z.string().trim().min(1).max(2500),
  variations: z
    .array(
      z.object({
        symptom: z.string().trim().min(1).max(400),
        causeAndFix: z.string().trim().min(1).max(1200),
      })
    )
    .default([]),
});
export type KbTaskBody = z.infer<typeof KbTaskBodySchema>;

export const KbConceptBodySchema = z.object({
  oneSentence: z.string().trim().min(1).max(600),
  mentalModel: z.string().trim().min(1).max(2000),
  howItWorksMarkdown: z.string().trim().min(1).max(20000),
  flowSteps: z
    .array(
      z.object({
        stage: z.string().trim().min(1).max(160),
        detail: z.string().trim().min(1).max(600),
        branch: z.string().trim().max(200).nullable().optional(),
      })
    )
    .default([]),
  misconceptions: z
    .array(
      z.object({
        wrongBelief: z.string().trim().min(1).max(600),
        reality: z.string().trim().min(1).max(1000),
        fromYourSessions: z.boolean().default(false),
      })
    )
    .default([]),
  whyItMatters: z.string().trim().min(1).max(2000),
  callouts: z.array(KbCalloutSchema).default([]),
  checkYourself: z
    .array(
      z.object({
        question: z.string().trim().min(1).max(600),
        answer: z.string().trim().min(1).max(1200),
      })
    )
    .default([]),
  interviewAngle: z.string().trim().max(1200).nullable().optional(),
});
export type KbConceptBody = z.infer<typeof KbConceptBodySchema>;

export const KbReferenceBodySchema = z.object({
  name: z.string().trim().min(1).max(160),
  manualSection: z.string().trim().max(16).nullable().optional(),
  summaryLine: z.string().trim().min(1).max(300),
  synopsis: z.string().max(2000).nullable().optional(),
  description: z.string().trim().min(1).max(12000),
  configPath: z.string().max(400).nullable().optional(),
  reloadCommand: z.string().max(400).nullable().optional(),
  options: z
    .array(
      z.object({
        option: z.string().trim().min(1).max(200),
        meaning: z.string().trim().min(1).max(1000),
        example: z.string().max(400).nullable().optional(),
      })
    )
    .default([]),
  lookupColumns: z
    .tuple([z.string().min(1), z.string().min(1), z.string().min(1)])
    .nullable()
    .optional(),
  lookupRows: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(200),
        value: z.string().trim().min(1).max(600),
        notes: z.string().max(600).nullable().optional(),
      })
    )
    .default([]),
  examples: z
    .array(
      z.object({
        description: z.string().trim().min(1).max(400),
        command: z.string().trim().min(1).max(2000),
        language: z.string().max(40).nullable().optional(),
        output: KbAnnotatedOutputSchema.nullable().optional(),
      })
    )
    .default([]),
  outputFields: z
    .array(
      z.object({
        field: z.string().trim().min(1).max(200),
        meaning: z.string().trim().min(1).max(600),
      })
    )
    .default([]),
  exitStatus: z
    .array(
      z.object({
        code: z.string().trim().min(1).max(60),
        meaning: z.string().trim().min(1).max(400),
      })
    )
    .default([]),
  files: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(300),
        purpose: z.string().trim().min(1).max(500),
      })
    )
    .default([]),
  gotchas: z.array(KbCalloutSchema).default([]),
  verifyCommand: z.string().max(300).nullable().optional(),
});
export type KbReferenceBody = z.infer<typeof KbReferenceBodySchema>;

export const KbGlossaryBodySchema = z.object({
  term: z.string().trim().min(1).max(160),
  aliases: z.array(z.string().trim().min(1).max(120)).default([]),
  definition: z.string().trim().min(1).max(2000),
  inContextExample: z.string().max(1000).nullable().optional(),
  distinctionNote: z.string().max(1000).nullable().optional(),
});
export type KbGlossaryBody = z.infer<typeof KbGlossaryBodySchema>;

export type KbEntryBody =
  | KbTaskBody
  | KbConceptBody
  | KbReferenceBody
  | KbGlossaryBody;

export interface KbBodyByType {
  task: KbTaskBody;
  concept: KbConceptBody;
  reference: KbReferenceBody;
  glossary: KbGlossaryBody;
}

export type KbTypedBody =
  | { entryType: "task"; body: KbTaskBody }
  | { entryType: "concept"; body: KbConceptBody }
  | { entryType: "reference"; body: KbReferenceBody }
  | { entryType: "glossary"; body: KbGlossaryBody };

export function parseKbEntryBody<T extends KbEntryType>(
  entryType: T,
  raw: unknown
): KbBodyByType[T];
export function parseKbEntryBody(
  entryType: KbEntryType,
  raw: unknown
): KbEntryBody {
  const data: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  switch (entryType) {
    case "task":
      return KbTaskBodySchema.parse(data);
    case "concept":
      return KbConceptBodySchema.parse(data);
    case "reference":
      return KbReferenceBodySchema.parse(data);
    case "glossary":
      return KbGlossaryBodySchema.parse(data);
  }
}

export function parseTypedKbEntryBody(
  entryType: KbEntryType,
  raw: unknown
): KbTypedBody {
  switch (entryType) {
    case "task":
      return { entryType: "task", body: parseKbEntryBody("task", raw) };
    case "concept":
      return { entryType: "concept", body: parseKbEntryBody("concept", raw) };
    case "reference":
      return {
        entryType: "reference",
        body: parseKbEntryBody("reference", raw),
      };
    case "glossary":
      return { entryType: "glossary", body: parseKbEntryBody("glossary", raw) };
  }
}

export function isSharedKbEntryType(entryType: KbEntryType): boolean {
  return entryType === "reference" || entryType === "glossary";
}

function collectCalloutText(c: KbCallout | null | undefined, out: string[]): void {
  if (!c) return;
  out.push(c.title, c.body);
}

function collectOutputText(
  o: KbAnnotatedOutput | null | undefined,
  out: string[]
): void {
  if (!o) return;
  out.push(o.text);
  for (const a of o.annotations) {
    out.push(a.token, a.explanation);
  }
}

export type FlattenKbEntrySearchTextInput = {
  title: string;
  shortDescription: string;
  appliesTo: string[];
} & KbTypedBody;

export function flattenKbEntrySearchText(
  params: FlattenKbEntrySearchTextInput
): string {
  const parts: string[] = [
    params.title,
    params.shortDescription,
    ...params.appliesTo,
  ];

  switch (params.entryType) {
    case "task": {
      const b = params.body;
      parts.push(b.scenario, b.doneWhen, ...b.prerequisites, b.whyItWorked);
      b.callouts.forEach((c) => collectCalloutText(c, parts));
      for (const s of b.steps) {
        parts.push(s.title, s.instruction);
        if (s.command) parts.push(s.command);
        collectOutputText(s.expectedOutput, parts);
        collectCalloutText(s.callout, parts);
        for (const br of s.branches) {
          parts.push(br.ifYouSee, br.action);
        }
      }
      parts.push(b.verify.description);
      if (b.verify.command) parts.push(b.verify.command);
      collectOutputText(b.verify.expectedOutput, parts);
      for (const v of b.variations) {
        parts.push(v.symptom, v.causeAndFix);
      }
      break;
    }
    case "concept": {
      const b = params.body;
      parts.push(b.oneSentence, b.mentalModel, b.howItWorksMarkdown, b.whyItMatters);
      if (b.interviewAngle) parts.push(b.interviewAngle);
      b.callouts.forEach((c) => collectCalloutText(c, parts));
      for (const f of b.flowSteps) {
        parts.push(f.stage, f.detail);
        if (f.branch) parts.push(f.branch);
      }
      for (const m of b.misconceptions) {
        parts.push(m.wrongBelief, m.reality);
      }
      for (const q of b.checkYourself) {
        parts.push(q.question, q.answer);
      }
      break;
    }
    case "reference": {
      const b = params.body;
      parts.push(b.name, b.summaryLine, b.description);
      if (b.manualSection) parts.push(b.manualSection);
      if (b.synopsis) parts.push(b.synopsis);
      if (b.configPath) parts.push(b.configPath);
      if (b.reloadCommand) parts.push(b.reloadCommand);
      if (b.verifyCommand) parts.push(b.verifyCommand);
      for (const opt of b.options) {
        parts.push(opt.option, opt.meaning);
        if (opt.example) parts.push(opt.example);
      }
      for (const r of b.lookupRows) {
        parts.push(r.key, r.value);
        if (r.notes) parts.push(r.notes);
      }
      for (const ex of b.examples) {
        parts.push(ex.description, ex.command);
        collectOutputText(ex.output, parts);
      }
      for (const f of b.outputFields) parts.push(f.field, f.meaning);
      for (const es of b.exitStatus) parts.push(es.code, es.meaning);
      for (const fl of b.files) parts.push(fl.path, fl.purpose);
      b.gotchas.forEach((c) => collectCalloutText(c, parts));
      break;
    }
    case "glossary": {
      const b = params.body;
      parts.push(b.term, ...b.aliases, b.definition);
      if (b.inContextExample) parts.push(b.inContextExample);
      if (b.distinctionNote) parts.push(b.distinctionNote);
      break;
    }
  }

  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join("\n");
}
