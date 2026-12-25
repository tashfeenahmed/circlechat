// SPDX-License-Identifier: AGPL-3.0-only
// Copies the ready-made skills from their public repositories into server/ready-skills, unchanged.
// The commits are fixed on purpose: read the difference before you move one to a newer version.
//   node tools/ready-skills.ts
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OUT = new URL("../server/ready-skills/", import.meta.url).pathname;
// installs: skills.sh, 25 Dec 2026
const SOURCES = [
  {
    repo: "coreyhaines31/marketingskills",
    commit: "52e78c7",
    by: "Corey Haines",
    license: "MIT",
    licenseFile: "LICENSE",
    skills: [
      ["skills/copywriting", "Copywriting", "300K", "Write or improve the text of a web page: headline, offer, call to action."],
      ["skills/seo-audit", "SEO check", "296K", "Find out why a website does not rank, and what to fix first."],
      ["skills/content-strategy", "Content plan", "211K", "Decide what to write about, for whom, and in which order."],
      ["skills/marketing-psychology", "Marketing psychology", "209K", "Use what is known about how people decide, in offers and pages."],
      ["skills/ai-seo", "Be found by AI search", "199K", "Get your company named in answers from ChatGPT, Claude and Google AI."],
      ["skills/copy-editing", "Edit a text", "192K", "Make a text shorter, clearer and stronger, and keep its voice."],
      ["skills/marketing-ideas", "Marketing ideas", "183K", "Get ideas to find customers that fit your size and budget."],
      ["skills/cold-email", "Cold email", "165K", "Write first emails and follow-ups to companies that do not know you."],
      ["skills/sales-enablement", "Sales material", "155K", "Make one-pagers, pitch decks, answers to objections and demo scripts."],
      ["skills/customer-research", "Customer research", "153K", "Learn what customers want from interviews, reviews and support mail."],
      ["skills/competitor-profiling", "Competitor profile", "131K", "Study a competitor from its website: offer, prices, strong and weak points."],
      ["skills/social", "Social media posts", "131K", "Plan and write posts for LinkedIn, X, Instagram and others."],
      ["skills/pricing", "Pricing", "120K", "Choose prices and plans, and plan a price change."],
      ["skills/emails", "Email series", "114K", "Write a welcome, trial or win-back series of emails."],
    ],
  },
  {
    repo: "mattpocock/skills",
    commit: "688f28b",
    by: "Matt Pocock",
    license: "MIT",
    licenseFile: "LICENSE",
    skills: [
      ["grilling", "Test my plan", "1.3M", "Get hard questions about a plan or a decision before you start."],
      ["to-questionnaire", "Make a questionnaire", "705K", "Turn an open decision into questions that another person can answer."],
    ],
  },
  {
    repo: "anthropics/skills",
    commit: "719bc4d",
    by: "Anthropic",
    license: "Apache-2.0",
    licenseFile: "skills/internal-comms/LICENSE.txt",
    skills: [["skills/internal-comms", "Team updates", "98K", "Write status updates, newsletters and answers to common questions for your team."]],
  },
  {
    repo: "anthropics/knowledge-work-plugins",
    commit: "cda82fc",
    by: "Anthropic",
    license: "Apache-2.0",
    licenseFile: "LICENSE",
    skills: [
      ["customer-support/skills/draft-response", "Reply to a customer", "3.2K", "Answer a question, a complaint or a billing problem in the right tone."],
      ["customer-support/skills/ticket-triage", "Sort support requests", "3.4K", "Give each request a type and a priority, and find duplicates."],
      ["operations/skills/status-report", "Status report", "3.6K", "Write a weekly or monthly report with numbers, risks and next steps."],
    ],
  },
] as const;
const FIRST = ["copywriting", "draft-response", "seo-audit"];

const walk = (dir: string, base = ""): string[] =>
  readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir, join(base, e.name)) : e.isFile() ? [join(base, e.name)] : []));

const tmp = mkdtempSync(join(tmpdir(), "cc-ready-"));
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "licenses"), { recursive: true });
const index: Record<string, unknown>[] = [];
for (const s of SOURCES) {
  const dir = join(tmp, s.repo.replace("/", "_"));
  execFileSync("git", ["clone", "-q", "--filter=blob:none", `https://github.com/${s.repo}`, dir]);
  execFileSync("git", ["-C", dir, "checkout", "-q", s.commit]);
  const commit = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const licenseFile = `licenses/${s.repo.replace("/", "-")}.txt`;
  cpSync(join(dir, s.licenseFile), join(OUT, licenseFile));
  for (const [where, title, installs, short] of s.skills) {
    // a bare name is looked up: some repositories sort their skills into groups
    const path = where.includes("/") ? where : walk(dir).find((f) => f.endsWith(`/${where}/SKILL.md`) && !f.startsWith(".git"))!.slice(0, -"/SKILL.md".length);
    const name = path.split("/").at(-1)!;
    if (!existsSync(join(dir, path, "SKILL.md"))) throw new Error(`${s.repo}: ${path} is gone`);
    const files = walk(join(dir, path)).filter((f) => /\.(md|txt|csv|json)$/.test(f) && !/^(evals\/|LICENSE)/.test(f)).sort();
    for (const f of files) {
      mkdirSync(join(OUT, name, f, ".."), { recursive: true });
      writeFileSync(join(OUT, name, f), readFileSync(join(dir, path, f)));
    }
    index.push({ name, title, short, by: s.by, installs, license: s.license, licenseFile, url: `https://github.com/${s.repo}/tree/${commit}/${path}`, ...(FIRST.includes(name) ? { first: true } : {}), files: files.filter((f) => f !== "SKILL.md") });
  }
}
writeFileSync(join(OUT, "index.json"), JSON.stringify(index, null, 1) + "\n");
rmSync(tmp, { recursive: true, force: true });
console.log(`${index.length} skills`);
