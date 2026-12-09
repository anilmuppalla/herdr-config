import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalKey,
  humanizeSlug,
  isJunkName,
  describeSource,
  buildSources,
  matchesQuery,
  groupByChat,
} from "./sources.js";

test("canonicalKey deduplicates Notion, Hex, GitHub, Linear, and Claude artifact variants", () => {
  assert.equal(
    canonicalKey("https://app.notion.com/p/suno-ai/Sessions-Harness-42ab01573ccf8022aa43dc5dcc913e99"),
    canonicalKey("https://app.notion.com/p/42ab01573ccf8022aa43dc5dcc913e99"),
  );
  assert.equal(
    canonicalKey("https://app.notion.com/p/suno-ai/Sessions-Harness-42ab01573ccf8022aa43dc5dcc913e99?source=copy_link"),
    canonicalKey("https://app.notion.com/p/42ab01573ccf8022aa43dc5dcc913e99"),
  );
  assert.equal(
    canonicalKey("https://app.hex.tech/883a3868-44c8-45f6-aef6-baa783bac922/code-app/01a1e5ff-0354-73fc-b768-9780e44ae859/latest"),
    canonicalKey("https://app.hex.tech/883a3868-44c8-45f6-aef6-baa783bac922/code/01a1e5ff-0354-73fc-b768-9780e44ae859/refs/01a1e5ff-0354-73fc-b768-9780e44ae859?view=preview&agent=0"),
  );
  assert.equal(
    canonicalKey("https://github.com/suno-ai/glockenspiel/blob/main/suno_utils/docs/agent/edit/README.md"),
    canonicalKey("https://github.com/suno-ai/glockenspiel/blob/7003220b0bf/suno_utils/docs/agent/edit/README.md"),
  );
  assert.equal(
    canonicalKey("https://claude.ai/artifact/WJjQNQWxtLVyr6yXnbJRTp#a0fd32cc-c99b"),
    canonicalKey("https://claude.ai/artifact/WJjQNQWxtLVyr6yXnbJRTp"),
  );
});

test("isJunkName rejects noisy extracted labels", () => {
  assert.equal(isJunkName("Published: no"), true);
  assert.equal(isJunkName("artifact"), true);
  assert.equal(isJunkName("7d6b443e-5a4c"), true);
  assert.equal(isJunkName("Open the preview"), true);
  assert.equal(isJunkName("your copy"), true);
  assert.equal(isJunkName("app-git-claude-song-room-demo.suno.run/prototypes/simple-create/song-room"), true);
  assert.equal(isJunkName("I want to share a summary to the interview channels of candidates for these roles"), true);
  assert.equal(isJunkName("Open Task — Q1 2027 Roadmap"), false);
  assert.equal(isJunkName("hiring plan"), false);
});

test("humanizeSlug formats slugs and preserves ticket keys and acronyms", () => {
  assert.equal(humanizeSlug("ope-43-review"), "OPE-43 review");
  assert.equal(humanizeSlug("how-open-task-works"), "How open task works");
  assert.equal(humanizeSlug("open-task-edits"), "Open task edits");
  assert.equal(humanizeSlug("ai-api-prd"), "AI API PRD");
});

test("describeSource fixes Riff, Linear, GitHub, Datadog, Slack, and untitled Google Docs", () => {
  const riff = describeSource("https://riff.suno.run/apps/open-task-edits", "Published: no");
  assert.equal(riff.title, "Open task edits");
  assert.equal(riff.badge, "Riff App");
  assert.equal(riff.category, "docs");

  const linear = describeSource(
    "https://linear.app/sunomusic/issue/OPE-40/measure-tempo-key-and-length-on-each-result",
    "OPE-40",
  );
  assert.equal(linear.title, "OPE-40: Measure tempo key and length on each result");
  assert.equal(linear.badge, "Linear");
  assert.equal(linear.category, "work");

  const gh = describeSource(
    "https://github.com/suno-ai/glockenspiel/blob/fe1a7f/suno_utils/suno_utils/worker/modal_runner_cycle.py",
    "modal_runner_cycle.py",
  );
  assert.equal(gh.title, "modal_runner_cycle.py");
  assert.equal(gh.subtitle, "glockenspiel · suno_utils/worker");
  assert.equal(gh.category, "code");

  const gdoc = describeSource(
    "https://docs.google.com/document/d/1UmJuxPHQk9kbfgvEKcCh6c6zVfuk7RDf6hGB6EVFZuI",
    null,
  );
  assert.equal(gdoc.untitled, true);
  assert.match(gdoc.title, /Untitled Google Doc/);
  assert.equal(gdoc.category, "docs");

  const slack = describeSource(
    "https://suno-main.slack.com/archives/C0CHCAU4GBA/p1796232030468239",
    null,
  );
  assert.equal(slack.category, "threads");
  assert.equal(slack.at, 1796232030000);
});

test("buildSources enriches untitled published artifacts from referenced and other spaces", () => {
  const { items } = buildSources({
    spaceId: "sp1",
    allPublished: {
      sp1: [
        { url: "https://claude.ai/artifact/B9YoQBSUgpJthgH2myiQWE", name: "artifact", kind: "page", agent: "t1d8", at: 1000 },
        { url: "https://claude.ai/artifact/1nY7CAECYNeJ2jPyqJKpCK", name: "artifact", kind: "page", agent: "t1c2", at: 2000 },
        { url: "https://claude.ai/artifact/6cA58LTJjTWcrtQrUmgzEY", name: "ope-43-review", kind: "page", agent: "Charts", at: 3000 },
      ],
      sp2: [
        { url: "https://claude.ai/artifact/1nY7CAECYNeJ2jPyqJKpCK", name: "Open Task Q1 2027 roadmap", kind: "doc", agent: "Other", at: 1500 },
      ],
    },
    referenced: {
      "https://claude.ai/artifact/B9YoQBSUgpJthgH2myiQWE": {
        name: "Full-Stack AI Engineer onsite rounds: rubrics and manager notes",
        agent: "Interview channel",
      },
      "https://claude.ai/artifact/6cA58LTJjTWcrtQrUmgzEY": {
        name: "OPE-43 Review",
        agent: "Charts",
      },
      "https://app.notion.com/p/suno-ai/Sessions-Harness-42ab01573ccf8022aa43dc5dcc913e99": {
        name: "Sessions Harness",
        agent: "Notion chat",
      },
      "https://app.notion.com/p/42ab01573ccf8022aa43dc5dcc913e99": {
        name: "Sessions Harness",
        agent: "Notion chat",
      },
    },
  });

  const byKey = new Map(items.map((x) => [x.key, x]));
  assert.equal(byKey.get("artifact:B9YoQBSUgpJthgH2myiQWE").title, "Full-Stack AI Engineer onsite rounds: rubrics and manager notes");
  assert.equal(byKey.get("artifact:B9YoQBSUgpJthgH2myiQWE").agent, "Interview channel"); // enriched from referenced over raw t1d8
  assert.equal(byKey.get("artifact:1nY7CAECYNeJ2jPyqJKpCK").title, "Open Task Q1 2027 roadmap");
  assert.equal(byKey.get("artifact:1nY7CAECYNeJ2jPyqJKpCK").badge, "Doc"); // inherited kind: doc from other space
  assert.equal(byKey.get("artifact:6cA58LTJjTWcrtQrUmgzEY").title, "OPE-43 Review");
  assert.equal(items.filter((x) => x.badge === "Notion").length, 1); // deduplicated!
  assert.equal(matchesQuery(byKey.get("artifact:6cA58LTJjTWcrtQrUmgzEY"), "ope-43"), true);
  assert.equal(groupByChat(items).length >= 2, true);
});
