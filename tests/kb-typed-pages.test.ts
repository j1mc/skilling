import type { AddressInfo } from "node:net";
import { ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/client/api/client.js";
import { createAppServer } from "../src/server/app.js";
import { createRateLimiter } from "../src/server/auth/rateLimiter.js";
import { openDatabase } from "../src/server/db/connection.js";
import { openSqliteDataStore } from "../src/server/db/sqliteDataStore.js";
import { parseTypedKbQuery } from "../src/server/kb/searchTokenizer.js";
import { createLLMService } from "../src/server/llm/llmService.js";
import { setBedrockClientForTests } from "../src/server/llm/providers/bedrockProvider.js";
import type { LLMService } from "../src/server/llm/types.js";
import { buildTopicDetail } from "../src/server/socratic/turnOrchestrator.js";
import {
  flattenKbEntrySearchText,
  parseKbEntryBody,
} from "../src/shared/kbSchemas.js";

afterEach(() => {
  setBedrockClientForTests(null);
});

describe("Typed KB schemas & query parser", () => {
  it("validates Task, Concept, Reference, and Glossary structured bodies and flattens search text", () => {
    const taskTroubleshooting = parseKbEntryBody("task", {
      scenario: "Host reaches LAN gateway but fails external DNS lookups.",
      doneWhen: "dig @8.8.8.8 example.com returns NOERROR and default route resolves.",
      prerequisites: ["Shell access", "iproute2 installed"],
      callouts: [
        {
          severity: "warning",
          title: "Temporary change",
          body: "Persist via netplan or NetworkManager after verifying.",
        },
      ],
      steps: [
        {
          stepNumber: 1,
          title: "Inspect routing table",
          instruction: "List active IPv4 routes.",
          command: "ip route show",
          expectedOutput: {
            text: "default via 192.168.1.1 dev eth0",
            annotations: [
              {
                marker: 1,
                token: "via 192.168.1.1",
                explanation: "Default gateway next hop",
              },
            ],
          },
          branches: [
            {
              ifYouSee: "No default route line",
              action: "Restore default route",
              goToStep: 2,
            },
          ],
        },
        {
          stepNumber: 2,
          title: "Add default route",
          instruction: "Restore default gateway via eth0.",
          command: "ip route add default via 192.168.1.1 dev eth0",
        },
      ],
      verify: {
        description: "Verify DNS query returns NOERROR.",
        command: "dig @8.8.8.8 example.com",
      },
      whyItWorked: "Traffic outside the local subnet now matches the default gateway.",
      variations: [],
    });
    expect("steps" in taskTroubleshooting).toBe(true);

    const taskProcedure = parseKbEntryBody("task", {
      scenario: "Configure a dedicated loopback alias.",
      doneWhen: "ping -c 1 127.0.0.2 succeeds.",
      prerequisites: [],
      callouts: [],
      steps: [
        {
          stepNumber: 1,
          title: "Assign address",
          instruction: "Add 127.0.0.2/8 to lo.",
          command: "ip addr add 127.0.0.2/8 dev lo",
        },
      ],
      verify: {
        description: "Ping loopback alias.",
        command: "ping -c 1 127.0.0.2",
      },
      whyItWorked: "Loopback interface accepts the new /8 alias.",
    });
    expect("steps" in taskProcedure).toBe(true);

    const concept = parseKbEntryBody("concept", {
      oneSentence: "Linux selects the route whose network mask has the most matching prefix bits.",
      mentalModel: "Sorted directory from /32 down to /0.",
      howItWorksMarkdown: "The kernel picks longest prefix match first, then lowest metric.",
      flowSteps: [
        { stage: "Lookup", detail: "Compare destination IP against FIB entries." },
      ],
      misconceptions: [
        {
          wrongBelief: "Lower route metric overrides a shorter prefix.",
          reality: "Prefix length always wins over metric.",
          fromYourSessions: true,
        },
      ],
      whyItMatters: "Prevents split-tunnel leaks and surprise egress paths.",
      callouts: [
        {
          severity: "note",
          title: "Metric tie-break",
          body: "Metric only breaks ties between identical prefix lengths.",
        },
      ],
      checkYourself: [
        {
          question: "Which wins: 10.0.0.0/8 metric 10 or 10.1.0.0/16 metric 500?",
          answer: "10.1.0.0/16 wins because /16 is more specific than /8.",
        },
      ],
      interviewAngle: "Mention longest prefix match before ECMP/metric.",
    });
    expect("oneSentence" in concept).toBe(true);

    const refCmd = parseKbEntryBody("reference", {
      name: "ip-route",
      manualSection: "8",
      summaryLine: "routing table management",
      synopsis: "ip route show | ip route get DEST",
      description: "Inspect and modify kernel routing tables.",
      options: [{ option: "get ADDR", meaning: "Resolve single route" }],
      examples: [
        {
          description: "Trace route to 1.1.1.1",
          command: "ip route get 1.1.1.1",
          output: {
            text: "1.1.1.1 via 192.168.1.1 dev eth0 src 192.168.1.42",
            annotations: [
              {
                marker: 1,
                token: "via 192.168.1.1",
                explanation: "Selected next hop",
              },
            ],
          },
        },
      ],
      outputFields: [{ field: "src", meaning: "Source IP chosen by kernel" }],
      exitStatus: [{ code: "0", meaning: "Success" }],
      files: [{ path: "/etc/iproute2/rt_tables", purpose: "Named routing tables" }],
      gotchas: [
        {
          severity: "warning",
          title: "Persistence",
          body: "Transient unless configured in network manager.",
        },
      ],
      verifyCommand: "ip -V",
    });
    expect("summaryLine" in refCmd).toBe(true);

    const refCfg = parseKbEntryBody("reference", {
      name: "resolv.conf",
      summaryLine: "DNS resolver configuration",
      synopsis: "nameserver IP\nsearch DOMAIN",
      description: "Configures system stub resolver nameservers.",
      configPath: "/etc/resolv.conf",
      files: [{ path: "/etc/resolv.conf", purpose: "Resolver configuration" }],
    });
    expect("summaryLine" in refCfg).toBe(true);

    const refTable = parseKbEntryBody("reference", {
      name: "rfc1918",
      summaryLine: "IPv4 Private Address Blocks",
      description: "Private address space reserved by RFC 1918.",
      lookupColumns: ["CIDR", "Range", "Hosts"],
      lookupRows: [
        { key: "10.0.0.0/8", value: "10.0.0.0 - 10.255.255.255", notes: "Class A" },
      ],
    });
    expect("summaryLine" in refTable).toBe(true);

    const glossary = parseKbEntryBody("glossary", {
      term: "Longest Prefix Match",
      aliases: ["LPM"],
      definition: "Routing rule preferring the most specific subnet mask.",
      inContextExample: "10.1.2.0/24 beats 10.1.0.0/16 for 10.1.2.5.",
      distinctionNote: "Distinct from administrative distance and route metric.",
    });
    expect("term" in glossary).toBe(true);

    const flat = flattenKbEntrySearchText({
      entryType: "concept",
      title: "How Linux Chooses a Route",
      shortDescription: "Longest prefix match routing summary.",
      appliesTo: ["Linux 6.x", "iproute2"],
      body: concept,
    });
    expect(flat).toContain("Linux 6.x");
    expect(flat).toContain("Longest prefix match");

    expect(() =>
      parseKbEntryBody("task", {
        scenario: "Empty steps",
        doneWhen: "Never",
        steps: [],
        verify: { description: "none" },
        whyItWorked: "none",
      })
    ).toThrow();
    expect(() =>
      parseKbEntryBody("glossary", {
        oneSentence: "Wrong shape",
      })
    ).toThrow();
  });

  it("parses typed query prefixes into entryType filters cleanly", () => {
    expect(parseTypedKbQuery("ref:ip route")).toEqual({
      entryTypeFilter: "reference",
      textQuery: "ip route",
    });
    expect(parseTypedKbQuery("task:gateway")).toEqual({
      entryTypeFilter: "task",
      textQuery: "gateway",
    });
    expect(parseTypedKbQuery("concept:routing")).toEqual({
      entryTypeFilter: "concept",
      textQuery: "routing",
    });
    expect(parseTypedKbQuery("glossary:CIDR")).toEqual({
      entryTypeFilter: "glossary",
      textQuery: "CIDR",
    });
    expect(parseTypedKbQuery("longest prefix match")).toEqual({
      textQuery: "longest prefix match",
    });
  });
});

describe("Shared KB preservation & non-fatal post-session planning", () => {
  it("preserves shared Reference and Glossary pages across topics when one topic is deleted", async () => {
    const store = await openSqliteDataStore(":memory:");
    try {
      const topicA = await store.createTopic({ title: "Linux Networking A", targetLevel: 4 });
      const topicB = await store.createTopic({ title: "Kubernetes Networking B", targetLevel: 4 });
      const [subA] = await store.upsertSubskills(topicA.id, [
        { sortOrder: 1, title: "Host Routing", level: 2 },
      ]);
      const [subB] = await store.upsertSubskills(topicB.id, [
        { sortOrder: 1, title: "Pod CNI Routing", level: 2 },
      ]);
      if (!subA || !subB) {
        throw new Error("Expected subskills to be created");
      }

      const scopedConcept = await store.upsertKbEntry({
        topicId: topicA.id,
        entryType: "concept",
        subtype: null,
        title: "Topic A Routing Concept",
        shortDescription: "Topic-owned concept.",
        appliesToJson: '["Linux"]',
        bodyJson: JSON.stringify({
          oneSentence: "Concept specific to topic A.",
          mentalModel: "Table lookup.",
          howItWorksMarkdown: "Route lookup.",
          flowSteps: [],
          misconceptions: [],
          whyItMatters: "Debugging connectivity.",
          callouts: [],
          checkYourself: [],
        }),
        searchText: "Topic A Routing Concept",
        subskillLinks: [{ subskillId: subA.id, topicId: topicA.id, sortOrder: 1 }],
      });

      const topicBConcept = await store.upsertKbEntry({
        topicId: topicB.id,
        entryType: "concept",
        subtype: null,
        title: "Topic B CNI Concept",
        shortDescription: "Concept owned by Topic B.",
        appliesToJson: '["Kubernetes"]',
        bodyJson: JSON.stringify({
          oneSentence: "Concept specific to topic B.",
          mentalModel: "Overlay encapsulation.",
          howItWorksMarkdown: "VXLAN packet flow.",
          flowSteps: [],
          misconceptions: [],
          whyItMatters: "Cross-node pod routing.",
          callouts: [],
          checkYourself: [],
        }),
        searchText: "Topic B CNI Concept",
        subskillLinks: [{ subskillId: subB.id, topicId: topicB.id, sortOrder: 1 }],
      });

      const sharedRef = await store.upsertKbEntry({
        topicId: null,
        entryType: "reference",
        subtype: "command",
        title: "ip-route(8)",
        shortDescription: "Shared kernel route table reference.",
        appliesToJson: '["Linux 6.x"]',
        bodyJson: JSON.stringify({
          name: "ip-route",
          manualSection: "8",
          summaryLine: "manage IP routes",
          synopsis: "ip route show",
          description: "Inspect and manage kernel IP routing tables.",
          options: [],
          lookupRows: [],
          examples: [],
          outputFields: [],
          exitStatus: [],
          files: [],
          gotchas: [],
        }),
        searchText: "ip-route(8) kernel route table",
        subskillLinks: [
          { subskillId: subA.id, topicId: topicA.id, sortOrder: 1 },
          { subskillId: subB.id, topicId: topicB.id, sortOrder: 1 },
        ],
      });

      const sharedGlossary = await store.upsertKbEntry({
        topicId: null,
        entryType: "glossary",
        subtype: null,
        title: "CIDR",
        shortDescription: "Classless Inter-Domain Routing prefix notation.",
        appliesToJson: '["IPv4", "IPv6"]',
        bodyJson: JSON.stringify({
          term: "CIDR",
          aliases: [],
          definition: "Variable-length subnet prefix notation like /24.",
          distinctionNote: "Replaces fixed classful A/B/C boundaries.",
        }),
        searchText: "CIDR subnet prefix notation",
        subskillLinks: [
          { subskillId: subA.id, topicId: topicA.id, sortOrder: 1 },
          { subskillId: subB.id, topicId: topicB.id, sortOrder: 1 },
        ],
      });

      // ownedKbEntryCount excludes linked shared References & Glossary
      const summaries = await store.listTopics();
      const summaryA = summaries.find((t) => t.id === topicA.id);
      const summaryB = summaries.find((t) => t.id === topicB.id);
      expect(summaryA?.ownedKbEntryCount).toBe(1);
      expect(summaryB?.ownedKbEntryCount).toBe(1);
      const detailA = await buildTopicDetail(store, topicA.id);
      expect(detailA?.kbEntryCount).toBe(3);
      expect(detailA?.ownedKbEntryCount).toBe(1);

      // Default delete preserves topic-owned KB entries detached in the library
      await store.deleteTopic(topicA.id);

      const preservedConcept = await store.getKbEntryById(scopedConcept.id);
      expect(preservedConcept).not.toBeNull();
      expect(preservedConcept?.topicId).toBeNull();
      const conceptHits = await store.searchKbEntries("Topic A Routing Concept");
      expect(conceptHits.some((h) => h.entryId === scopedConcept.id)).toBe(true);
      expect(await store.getKbEntryById(sharedRef.id)).not.toBeNull();
      expect(await store.getKbEntryById(sharedGlossary.id)).not.toBeNull();

      // Topic A links detached, Topic B links intact (scoped concept + shared entries)
      expect(await store.listKbEntrySubskills({ topicId: topicA.id })).toEqual([]);
      const topicBLinks = await store.listKbEntrySubskills({ topicId: topicB.id });
      expect(topicBLinks.map((l) => l.entryId).sort()).toEqual(
        [topicBConcept.id, sharedRef.id, sharedGlossary.id].sort()
      );

      // Explicit opt-in deletes Topic B's owned KB entries while keeping shared entries
      await store.deleteTopic(topicB.id, { deleteKbEntries: true });
      expect(await store.getKbEntryById(topicBConcept.id)).toBeNull();
      expect(await store.getKbEntryById(sharedRef.id)).not.toBeNull();
      expect(await store.getKbEntryById(sharedGlossary.id)).not.toBeNull();
      expect(await store.listKbEntrySubskills({ topicId: topicB.id })).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("closes a session cleanly even when non-fatal post-session KB planning throws", async () => {
    const db = openDatabase(":memory:");
    const failingPlanLlm: LLMService = {
      async *streamSocraticTurn() {
        yield {
          type: "state_patch",
          tutorPhase: "teaching",
          subskills: [{ id: "sub-1", title: "Routing Basics", level: 2 }],
          currentSubskillId: "sub-1",
        };
        yield { type: "text_delta", delta: "Explain longest prefix match." };
        yield { type: "done", fullText: "Explain longest prefix match." };
      },
      async extractFlashcardsFromSession() {
        return [
          {
            subskillId: "sub-1",
            cardType: "concept",
            front: "What is longest prefix match?",
            back: "Selecting the route with the longest matching subnet mask.",
          },
        ];
      },
      async planKbEntries() {
        throw new Error("Simulated Bedrock synthesis throttle");
      },
      async generateKbEntry() {
        throw new Error("Not used");
      },
      async answerQuickQuestion() {
        return { answerMarkdown: "ok", suggestedTitle: "ok" };
      },
      async testConnection(cfg) {
        return {
          ok: true,
          provider: cfg.provider,
          model: cfg.model,
          latencyMs: 1,
          message: "ok",
        };
      },
    };

    const server = createAppServer({
      db,
      env: {},
      llmService: failingPlanLlm,
      rateLimiter: createRateLimiter(),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    const client = createApiClient({ baseUrl: `http://127.0.0.1:${addr.port}` });

    try {
      const { topic } = await client.createTopic({ title: "Routing", targetLevel: 4 });
      const { session } = await client.startTopicSession(topic.id);
      for await (const _ev of client.streamSocraticTurn(session.id, {
        content: "Turn 1: longest prefix match picks /24 over /16.",
      })) {
        // consume
      }
      for await (const _ev of client.streamSocraticTurn(session.id, {
        content: "Turn 2: metric applies after prefix tie.",
      })) {
        // consume
      }

      const closed = await client.closeSession(session.id);
      expect(closed.session.status).toBe("paused");
      expect(closed.draftCards).toHaveLength(1);
      expect(closed.summary.kbSuggestionsCreated).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      db.close();
    }
  });

  it("routes planKbEntries and generateKbEntry via Bedrock synthesis profile and parses JSON", async () => {
    const capturedCommands: ConverseCommand[] = [];
    let callCount = 0;

    setBedrockClientForTests({
      async send(cmd) {
        if (cmd instanceof ConverseCommand) {
          capturedCommands.push(cmd);
        }
        callCount += 1;
        const payload =
          callCount === 1
            ? {
                suggestions: [
                  {
                    subskillId: "sub-1",
                    entryType: "reference",
                    subtype: "command",
                    targetEntryId: null,
                    proposedTitle: "ss(8)",
                    rationale: "Essential socket inspection reference from session.",
                  },
                ],
              }
            : {
                title: "ss(8)",
                shortDescription: "Inspect Linux sockets without reading /proc linearly.",
                appliesTo: ["Linux 6.x", "iproute2"],
                confidence: 0.93,
                body: {
                  name: "ss",
                  manualSection: "8",
                  summaryLine: "another utility to investigate sockets",
                  synopsis: "ss -tulpn",
                  description: "Displays active sockets using netlink diagnostics.",
                  options: [{ option: "-t", meaning: "TCP sockets" }],
                  lookupRows: [],
                  examples: [
                    {
                      description: "Show listening TCP sockets",
                      command: "ss -tlpn",
                      output: {
                        text: "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*",
                        annotations: [
                          {
                            marker: 1,
                            token: "LISTEN",
                            explanation: "Listening socket state",
                          },
                        ],
                      },
                    },
                  ],
                  outputFields: [{ field: "Recv-Q", meaning: "Queued bytes" }],
                  exitStatus: [{ code: "0", meaning: "Success" }],
                  files: [],
                  gotchas: [
                    {
                      severity: "note",
                      title: "Process names",
                      body: "Run with sudo to reveal foreign process PIDs.",
                    },
                  ],
                },
                relatedLinks: [],
              };

        return {
          output: {
            message: {
              role: "assistant",
              content: [{ text: JSON.stringify(payload) }],
            },
          },
          usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 },
        } as never;
      },
    });

    const synthProfileArn =
      "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/skilling-synthesis";
    const service = createLLMService(() => ({
      provider: "bedrock",
      model: "us.anthropic.claude-sonnet-4-6",
      baseUrl: "",
      cloudMode: true,
      bedrockConfigured: true,
      bedrockProfileArns: {
        socratic:
          "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/skilling-socratic",
        synthesis: synthProfileArn,
        extraction:
          "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/skilling-extraction-v2",
      },
    }));

    const planned = await service.planKbEntries({
      topicTitle: "Linux Sockets",
      topicDescription: "",
      subskills: [{ id: "sub-1", title: "Socket Diagnostics", level: 2, kbStatus: "locked" }],
      existingEntries: [],
      misconceptions: [],
      graduatedCards: [],
      transcript: [
        { role: "user", content: "I use ss -tlpn to inspect listeners." },
      ],
    });
    expect(planned.suggestions).toHaveLength(1);
    expect(planned.suggestions[0]?.proposedTitle).toBe("ss(8)");

    const generated = await service.generateKbEntry({
      entryType: "reference",
      subtype: "command",
      requestedTitle: "ss(8)",
      topicTitle: "Linux Sockets",
      subskills: [{ id: "sub-1", title: "Socket Diagnostics", level: 2 }],
      graduatedCards: [],
      misconceptions: [],
      transcript: [],
      linkableEntries: [],
    });
    expect(generated.title).toBe("ss(8)");
    expect("summaryLine" in generated.body).toBe(true);
    expect(generated.confidence).toBeCloseTo(0.93, 2);

    expect(capturedCommands).toHaveLength(2);
    expect(capturedCommands[0]?.input.modelId).toBe(synthProfileArn);
    expect(capturedCommands[1]?.input.modelId).toBe(synthProfileArn);
  });
});
