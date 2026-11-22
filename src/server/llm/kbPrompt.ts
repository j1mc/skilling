import type { KbEntrySubtype, KbEntryType } from "../../shared/contracts.js";
import type { KbGenerateEntryInput, KbPlanInput } from "./types.js";

export function buildKbPlanSystemPrompt(topicTitle: string): string {
  return [
    `You plan structured knowledgebase pages for "${topicTitle}" using four types:`,
    '- `concept`: explains a mechanism in plain language (title: "How X works" or noun phrase).',
    '- `task`: walks through fixing or building something (`subtype`: "troubleshooting" from a symptom with branches, or "procedure" linear setup; title starts with a verb like "Fix..." or "Configure...").',
    '- `reference`: shared lookup library (`subtype`: "command" man-page style e.g. `ip-route(8)`, "config_file" e.g. `/etc/resolv.conf`, or "lookup_table" e.g. `Linux bonding modes`).',
    '- `glossary`: shared concise definition of a term or acronym (title is the term itself, e.g. `Longest prefix match`).',
    "",
    "RULES:",
    "- Inspect `subskills`, `misconceptions`, `graduatedCards`, annotated `transcript` (`assessment` shows passed/failed/misconception_flagged/no_attempt), and `existingEntries`.",
    "- If `focusSubskillId` is set, focus proposals on that subskill (and shared references/glossary it needs).",
    "- Propose 0-6 high-value pages. Zero is fine if `existingEntries` already covers everything well.",
    "- Reuse existing shared `reference` and `glossary` entries in `existingEntries` instead of proposing duplicates. Set `targetEntryId` only to update an existing entry with genuinely new coverage.",
    "- Prioritize `concept` and `troubleshooting` tasks where the learner had failures, misconceptions, or non-attempts.",
    "",
    "Return ONLY JSON:",
    '{"suggestions":[{"subskillId":"...|null","entryType":"task|concept|reference|glossary","subtype":"troubleshooting|procedure|command|config_file|lookup_table|null","targetEntryId":"...|null","proposedTitle":"...","rationale":"..."}]}',
  ].join("\n");
}

export function buildKbPlanUserPayload(input: KbPlanInput): string {
  return JSON.stringify(input);
}

function getBodyShapeInstructions(
  entryType: KbEntryType,
  subtype: KbEntrySubtype | null
): string {
  if (entryType === "task") {
    const isTroubleshooting = subtype !== "procedure";
    return [
      `Write a TASK page (${isTroubleshooting ? "troubleshooting symptom-to-fix with diagnostic branches" : "step-by-step procedure"}).`,
      'Expected `body` schema:',
      '{',
      '  "scenario": "Concrete symptom or starting situation.",',
      '  "doneWhen": "Observable condition that proves success.",',
      '  "prerequisites": ["Root/sudo access", "..."],',
      '  "callouts": [{"severity":"note|important|warning|caution","title":"...","body":"..."}],',
      '  "steps": [{',
      '    "stepNumber": 1,',
      '    "title": "Action step title",',
      '    "instruction": "What to do and why.",',
      '    "command": "ip route show default",',
      '    "commandLanguage": "bash",',
      '    "expectedOutput": {"text":"default via 192.168.1.1 dev eth0 proto dhcp","annotations":[{"marker":1,"token":"via 192.168.1.1","explanation":"next-hop gateway"}]},',
      '    "branches": [{"ifYouSee":"No output","action":"Default route missing; continue to step 3","goToStep":3}],',
      '    "callout": null',
      '  }],',
      '  "verify": {"description":"...","command":"...","expectedOutput":null},',
      '  "whyItWorked": "Plain-language explanation linking cause and fix.",',
      '  "variations": [{"symptom":"...","causeAndFix":"..."}]',
      '}',
    ].join("\n");
  }

  if (entryType === "concept") {
    return [
      "Write a CONCEPT page explaining complex ideas in clear, human-understandable language.",
      "Include open/resolved learner `misconceptions` with `fromYourSessions: true` when drawn from the session data.",
      'Expected `body` schema:',
      '{',
      '  "oneSentence": "Crisp one-sentence core idea.",',
      '  "mentalModel": "Memorable analogy or mental model.",',
      '  "howItWorksMarkdown": "Layered prose explanation in Markdown (may include code/tables).",',
      '  "flowSteps": [{"stage":"Step name","detail":"What happens","branch":"optional condition or null"}],',
      '  "misconceptions": [{"wrongBelief":"...","reality":"...","fromYourSessions":true}],',
      '  "whyItMatters": "Practical operational or troubleshooting impact.",',
      '  "callouts": [{"severity":"note|important|warning|caution","title":"...","body":"..."}],',
      '  "checkYourself": [{"question":"...","answer":"..."}],',
      '  "interviewAngle": "Concise tip for explaining in a technical interview, or null."',
      '}',
    ].join("\n");
  }

  if (entryType === "reference") {
    const sub = subtype ?? "command";
    return [
      `Write a man-page-style REFERENCE page (subtype: ${sub}).`,
      "Accuracy rule: NEVER invent CLI flags, options, file paths or exit codes. Document only verified items; reflect any uncertainty in `confidence` and set `verifyCommand` (e.g. `man ip-route`).",
      'Expected `body` schema:',
      '{',
      '  "name": "ip-route",',
      '  "manualSection": "8",',
      '  "summaryLine": "show and manipulate the routing table",',
      '  "synopsis": "ip route { show | add | del | replace | get } ...",',
      '  "description": "Concise technical overview in Markdown.",',
      '  "configPath": "/etc/... or null",',
      '  "reloadCommand": "systemctl reload ... or null",',
      '  "options": [{"option":"get ADDR","meaning":"...","example":"ip route get 8.8.8.8"}],',
      '  "lookupColumns": ["Column 1","Column 2","Column 3"] or null,',
      '  "lookupRows": [{"key":"...","value":"...","notes":"..."}],',
      '  "examples": [{"description":"...","command":"...","language":"bash","output":{"text":"...","annotations":[{"marker":1,"token":"...","explanation":"..."}]}}],',
      '  "outputFields": [{"field":"...","meaning":"..."}],',
      '  "exitStatus": [{"code":"0","meaning":"Success"}],',
      '  "files": [{"path":"/etc/...","purpose":"..."}],',
      '  "gotchas": [{"severity":"warning","title":"...","body":"..."}],',
      '  "verifyCommand": "man ip-route"',
      '}',
    ].join("\n");
  }

  return [
    "Write a concise GLOSSARY entry defining one key term or acronym.",
    'Expected `body` schema:',
    '{',
    '  "term": "Longest prefix match",',
    '  "aliases": ["LPM"],',
    '  "definition": "Clear 1-3 sentence definition in Markdown.",',
    '  "inContextExample": "Concrete example showing the term in use, or null.",',
    '  "distinctionNote": "How it differs from an easily confused concept, or null."',
    '}',
  ].join("\n");
}

export function buildKbWriteSystemPrompt(
  entryType: KbEntryType,
  subtype: KbEntrySubtype | null
): string {
  return [
    "You are an expert technical writer authoring one structured Knowledgebase page for Skilling.",
    getBodyShapeInstructions(entryType, subtype),
    "",
    "QUALITY & SAFETY RULES:",
    "- Write factually accurate, standalone content. NEVER treat unverified or `failed`/`misconception_flagged`/`no_attempt` learner replies as correct answers.",
    "- Keep `shortDescription` to one clear scannable sentence.",
    "- Set `appliesTo` to relevant distros/tools/versions (e.g. `[\"Linux\", \"iproute2 6.x\"]`) or `[]` if general.",
    "- Use `caution` callouts for commands that can drop SSH access, overwrite data, or disrupt traffic.",
    "- If `existingEntry` is provided and `userEdited` is true, preserve the user's factual notes while updating structure.",
    "- Only emit `relatedLinks` pointing to exact `slug` values present in `linkableEntries`.",
    "- Return ONLY JSON matching:",
    '{"title":"...","shortDescription":"...","appliesTo":["..."],"confidence":0.9,"body":{...},"relatedLinks":[{"slug":"...","relation":"see_also|uses|explains|defines"}]}',
  ].join("\n");
}

export function buildKbWriteUserPayload(input: KbGenerateEntryInput): string {
  return JSON.stringify(input);
}
