#!/usr/bin/env node
// Dependabot の PR を「機械が merge してよいか・人が見るか」に分ける規則。正は kdot-hq の docs/dependabot-automation.md §3。
// 呼ぶのは .github/workflows/dependabot-automerge.yml の job policy（main の版を base の sha から取って回す＝PR の枝のコードは実行しない）。
// 同じファイルを kent7k/.dotfiles と kent7k/kdot-lintkit の .github/dependabot-policy.mjs に写す（repo ごとの差は下の REPOS だけ・
// 正は kdot-hq の scripts/ の版。写しのずれは ops-roll の線が見る・docs/github-cicd-secretary-plan-2026-10.md §11.3）。
// ここは判定と Job Summary の文面だけを持ち、ラベル・コメント・merge は workflow の段が行う（判定と実行を分ける）。
//
// 手元で確かめる:  node scripts/dependabot-policy.mjs --simulate   （代表のケースの判定を表で出す・GitHub には触らない）
// 規則を変えるときは、下の定数とこのファイルの test（scripts/dependabotPolicy.test.mjs）と docs の判定表を同じ commit で。
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const BOT = "dependabot[bot]";

/**
 * repo ごとの差（GITHUB_REPOSITORY で引く）。表に無い repo は全部「人」。
 * - humanOnly: 常に Kento が押す依存。kdot-hq は本番に直結する束 framework（dependabot.yml と同じ集合・親 doc §8 決定 2）。
 * - files: ecosystem ごとに、Dependabot が触ってよいファイル。これ以外が 1 本でもあれば人が見る。
 * - checks: 門の job（ci.yml）。全部 success のときだけ merge する。
 * - intake: 人へ回ったときに次にすること（Job Summary と PR のコメントの文面）。
 */
export const REPOS = {
  "kent7k/kdot-hq": {
    humanOnly: [
      /^next$/,
      /^react$/,
      /^react-dom$/,
      /^next-auth$/,
      /^@auth\//,
      /^@types\/react(-dom)?$/,
    ],
    humanWhy: "本番に直結する束 framework（常に人が押す）",
    files: { npm_and_yarn: [/^package\.json$/, /^pnpm-lock\.yaml$/] },
    checks: {
      check: "install --frozen-lockfile・gen・lint・test・build",
      secrets: "gitleaks",
    },
    intake: "`pnpm pr:intake <番号> --merge`",
  },
  "kent7k/.dotfiles": {
    // typescript は tsc -b の全部に効き、openai は夜の job が鍵で叩く（test が届かない）
    humanOnly: [/^typescript$/, /^openai$/],
    humanWhy: "全部の道具に効く依存（typescript・openai は常に人が押す）",
    // kdot/ の workspace（apps/*・libs/*・scripts・tsconfig）の package.json と lockfile 1 本
    files: {
      npm_and_yarn: [
        /^kdot\/(?:[^/]+\/){0,2}package\.json$/,
        /^kdot\/pnpm-lock\.yaml$/,
      ],
    },
    checks: {
      check:
        "build（install・sync:refs・lint:cli-ui・tsc -b・test）と env-track",
      secrets: "secret-guard（gitleaks）",
    },
    intake:
      "worktree で上げて build・test を通し、作業ブランチへ（kdot-hq docs/github-cicd-secretary-plan-2026-10.md §7 の 7）",
  },
  "kent7k/kdot-lintkit": {
    // main に入れても配られない（publish はタグの時だけ）。peer に効く major と本番依存の minor は表で人へ倒れる。
    // typescript は typescript-eslint の対応が追いつくまで上げない（kdot-hq と同じ 6 系に揃える）
    humanOnly: [/^typescript$/],
    humanWhy: "typescript（typescript-eslint の対応を見てから人が上げる）",
    files: {
      npm_and_yarn: [/^(?:[^/]+\/){0,2}package\.json$/, /^pnpm-lock\.yaml$/],
    },
    checks: { check: "install・pnpm check" },
    intake: "枝を取って確かめ、main へ（publish はタグの時だけ）",
  },
};

export const DEFAULT_REPO = "kent7k/kdot-hq";

/** 表に無い repo の規則＝何も通さない。 */
const UNKNOWN_REPO = {
  humanOnly: [],
  humanWhy: "",
  files: {},
  checks: { check: "門" },
  intake: "人が読む",
};

export const rulesOf = (repo) => REPOS[repo] ?? UNKNOWN_REPO;

const LEVEL = {
  "version-update:semver-patch": "patch",
  "version-update:semver-minor": "minor",
  "version-update:semver-major": "major",
};

const KIND = {
  "direct:development": "development",
  "direct:production": "production",
  indirect: "indirect",
};

/** 依存 1 件の判定。reason が空なら機械が merge してよい。 */
export function judgeDependency(dep, rules = rulesOf(DEFAULT_REPO)) {
  const name = dep.dependencyName ?? "";
  const ecosystem = dep.packageEcosystem ?? "";
  const level = LEVEL[dep.updateType] ?? "不明";
  const kind = KIND[dep.dependencyType] ?? "不明";
  const version = dep.prevVersion || dep.newVersion || "";
  const row = {
    name,
    ecosystem,
    kind,
    level,
    group: dep.dependencyGroup ?? "",
  };

  const reason = (() => {
    if (ecosystem === "github_actions")
      return "GitHub Actions の更新（権限に触れる・GITHUB_TOKEN は workflow を変える PR を merge できない）";
    if (!rules.files[ecosystem])
      return `規則の無い ecosystem（${ecosystem || "不明"}）`;
    if (rules.humanOnly.some((re) => re.test(name))) return rules.humanWhy;
    if (level === "major") return "major";
    if (level === "不明") return "update-type が読めない";
    if (level === "minor" && /^0\./.test(version))
      return "0.x の minor（major 扱い）";
    // 推移依存（indirect）と種別の読めない物は本番依存と同じ線で見る
    if (level === "minor" && kind !== "development")
      return `${kind === "production" ? "本番依存" : `${kind}（本番と同じ線）`}の minor`;
    return "";
  })();
  return { ...row, reason };
}

/**
 * PR 1 本の判定。
 * verdict: skip（Dependabot の PR でない）／review（人が見る）／auto（規則は通った）
 * merge:   verdict が auto・門が全部 success・mode が on のときだけ true
 */
export function decide({
  repo = DEFAULT_REPO,
  author,
  actor,
  deps = [],
  files = [],
  checks = {},
  mode = "dry-run",
}) {
  if (author !== BOT) {
    return {
      verdict: "skip",
      merge: false,
      rows: [],
      reasons: [`作者が ${BOT} でない（${author || "不明"}）`],
      red: [],
      next: "何もしない（人の PR は CONTRIBUTING.md の合流の手順）",
    };
  }
  const rules = rulesOf(repo);
  const rows = deps.map((d) => judgeDependency(d, rules));
  const reasons = [];
  if (!REPOS[repo]) reasons.push(`規則の無い repo（${repo || "不明"}）`);
  // 誰かが Dependabot の枝へ push した回（Claude が major を直した等）は、中身が Dependabot の物でなくなる
  if (actor !== BOT)
    reasons.push(`最後に枝を動かしたのが ${BOT} でない（${actor || "不明"}）`);
  if (rows.length === 0)
    reasons.push("更新の一覧が読めない（fetch-metadata が空）");
  for (const r of rows) if (r.reason) reasons.push(`${r.name}: ${r.reason}`);

  const ecosystems = [...new Set(rows.map((r) => r.ecosystem))];
  const allowed = ecosystems.flatMap((e) => rules.files[e] ?? []);
  if (files.length === 0) reasons.push("変更ファイルの一覧が読めない");
  const stray = files.filter((f) => !allowed.some((re) => re.test(f)));
  // Actions の PR は元から人が見るので、ファイルの理由を重ねない
  if (stray.length && allowed.length)
    reasons.push(`予期しないファイル: ${stray.slice(0, 5).join("・")}`);

  const red = Object.keys(rules.checks).filter((k) => checks[k] !== "success");
  const verdict = reasons.length ? "review" : "auto";
  const merge = verdict === "auto" && red.length === 0 && mode === "on";

  const next = (() => {
    if (verdict === "review")
      return red.length
        ? `CI の赤を直してから、人が読んで ${rules.intake}`
        : `人が読んで ${rules.intake}（見送るなら close か dependabot.yml の ignore）`;
    if (red.length)
      return "CI の赤を直す（main が赤なら main を先に）→ PR に `@dependabot rebase`";
    if (mode !== "on")
      return "dry-run なので何もしない（on なら merge していた）";
    return "なし（機械が squash merge する）";
  })();
  return { verdict, merge, rows, reasons, red, next };
}

const cell = (s) =>
  String(s || "—")
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ");

/** Job Summary（と、人へ回すときの PR コメント）の文面。 */
export function renderSummary(
  result,
  { checks = {}, mode = "dry-run", pr = "", repo = DEFAULT_REPO } = {},
) {
  const label = {
    auto: "機械が merge する対象",
    review: "人が見る",
    skip: "対象外",
  }[result.verdict];
  const lines = [
    `### Dependabot の判定${pr ? ` — #${pr}` : ""}`,
    "",
    `- **判定**: ${label}${result.verdict === "auto" && !result.merge ? "（今回は merge しない）" : ""}`,
    `- **mode**: ${mode}${mode === "on" ? "" : "（ラベル・コメント・merge はしない）"}`,
    `- **merge しない理由**: ${
      [
        ...result.reasons,
        ...result.red.map((k) => `門 ${k} が ${checks[k] || "無い"}`),
      ].join(" ／ ") || (result.merge ? "なし" : "dry-run")
    }`,
    `- **次に人がすること**: ${result.next}`,
    "",
    "| 依存 | ecosystem | 本番/開発 | update | 束 | 単体の判定 |",
    "|---|---|---|---|---|---|",
    ...result.rows.map(
      (r) =>
        `| ${cell(r.name)} | ${cell(r.ecosystem)} | ${cell(r.kind)} | ${cell(r.level)} | ${cell(r.group)} | ${r.reason ? `人: ${cell(r.reason)}` : "機械"} |`,
    ),
    "",
    "| 門（必須の検査） | 中身 | 結論 |",
    "|---|---|---|",
    ...Object.entries(rulesOf(repo).checks).map(
      ([k, v]) => `| ${k} | ${v} | ${cell(checks[k])} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

/** 代表のケース（test と --simulate が同じ物を使う）。 */
export function simulationCases() {
  const dep = (name, type, level, extra = {}) => ({
    dependencyName: name,
    dependencyType: type,
    updateType: `version-update:semver-${level}`,
    packageEcosystem: "npm_and_yarn",
    newVersion: "2.3.4",
    ...extra,
  });
  const base = {
    repo: DEFAULT_REPO,
    author: BOT,
    actor: BOT,
    files: ["package.json", "pnpm-lock.yaml"],
    checks: { check: "success", secrets: "success" },
    mode: "on",
  };
  const dev = "direct:development";
  const prod = "direct:production";
  const dots = {
    ...base,
    repo: "kent7k/.dotfiles",
    files: ["kdot/apps/x/package.json", "kdot/pnpm-lock.yaml"],
  };
  return [
    [
      "開発依存の patch",
      { ...base, deps: [dep("pkg-a", dev, "patch")] },
      "auto",
      true,
    ],
    [
      "開発依存の minor",
      { ...base, deps: [dep("pkg-a", dev, "minor")] },
      "auto",
      true,
    ],
    [
      "本番依存の patch",
      { ...base, deps: [dep("pkg-b", prod, "patch")] },
      "auto",
      true,
    ],
    [
      "本番依存の minor",
      { ...base, deps: [dep("pkg-b", prod, "minor")] },
      "review",
      false,
    ],
    ["major", { ...base, deps: [dep("pkg-a", dev, "major")] }, "review", false],
    [
      "security update（推移依存の patch・lockfile だけ）",
      {
        ...base,
        files: ["pnpm-lock.yaml"],
        deps: [dep("pkg-c", "indirect", "patch")],
      },
      "auto",
      true,
    ],
    [
      "security update（推移依存の minor）",
      {
        ...base,
        files: ["pnpm-lock.yaml"],
        deps: [dep("pkg-c", "indirect", "minor")],
      },
      "review",
      false,
    ],
    [
      "GitHub Actions の更新",
      {
        ...base,
        files: [".github/workflows/ci.yml"],
        deps: [
          dep("org/action", prod, "patch", {
            packageEcosystem: "github_actions",
          }),
        ],
      },
      "review",
      false,
    ],
    [
      "CI が赤",
      {
        ...base,
        checks: { check: "failure", secrets: "success" },
        deps: [dep("pkg-a", dev, "patch")],
      },
      "auto",
      false,
    ],
    [
      "Dependabot でない作者",
      { ...base, author: "someone", actor: "someone", deps: [] },
      "skip",
      false,
    ],
    [
      "予期しないファイル",
      {
        ...base,
        files: ["package.json", "pnpm-lock.yaml", "scripts/x.mjs"],
        deps: [dep("pkg-a", dev, "patch")],
      },
      "review",
      false,
    ],
    [
      "0.x の minor",
      { ...base, deps: [dep("pkg-z", dev, "minor", { newVersion: "0.35.0" })] },
      "review",
      false,
    ],
    [
      "束 framework",
      { ...base, deps: [dep("next", prod, "patch")] },
      "review",
      false,
    ],
    [
      "枝に人が push した",
      { ...base, actor: "someone", deps: [dep("pkg-a", dev, "patch")] },
      "review",
      false,
    ],
    [
      "束に 1 件だけ本番の minor",
      {
        ...base,
        deps: [dep("pkg-a", dev, "patch"), dep("pkg-b", prod, "minor")],
      },
      "review",
      false,
    ],
    [
      "dry-run",
      { ...base, mode: "dry-run", deps: [dep("pkg-a", dev, "patch")] },
      "auto",
      false,
    ],
    [
      "表に無い repo",
      { ...base, repo: "kent7k/other", deps: [dep("pkg-a", dev, "patch")] },
      "review",
      false,
    ],
    [
      "dotfiles: workspace の package.json と lockfile",
      {
        ...dots,
        files: [
          "kdot/package.json",
          "kdot/apps/law2obsidian/package.json",
          "kdot/pnpm-lock.yaml",
        ],
        deps: [dep("pkg-a", dev, "minor")],
      },
      "auto",
      true,
    ],
    [
      "dotfiles: 根の package.json は予期しない",
      { ...dots, files: ["package.json"], deps: [dep("pkg-a", dev, "patch")] },
      "review",
      false,
    ],
    [
      "dotfiles: typescript は人",
      { ...dots, deps: [dep("typescript", dev, "patch")] },
      "review",
      false,
    ],
    [
      "dotfiles: secret-guard が赤",
      {
        ...dots,
        checks: { check: "success", secrets: "failure" },
        deps: [dep("pkg-a", dev, "patch")],
      },
      "auto",
      false,
    ],
    [
      "dotfiles: next は束 framework でない（kdot-hq だけの線）",
      { ...dots, deps: [dep("next", dev, "patch")] },
      "auto",
      true,
    ],
    [
      "lintkit: 門は check だけ",
      {
        ...base,
        repo: "kent7k/kdot-lintkit",
        files: ["packages/eslint/package.json", "pnpm-lock.yaml"],
        checks: { check: "success" },
        deps: [dep("globals", prod, "patch")],
      },
      "auto",
      true,
    ],
    [
      "lintkit: typescript は人",
      {
        ...base,
        repo: "kent7k/kdot-lintkit",
        checks: { check: "success" },
        deps: [dep("typescript", dev, "patch")],
      },
      "review",
      false,
    ],
  ];
}

function main() {
  if (process.argv.includes("--simulate")) {
    console.log("| ケース | 判定 | merge | 理由 |\n|---|---|---|---|");
    for (const [title, input] of simulationCases()) {
      const r = decide(input);
      const why = [
        ...r.reasons,
        ...r.red.map((k) => `門 ${k} が ${input.checks[k]}`),
      ].join(" ／ ");
      console.log(
        `| ${title} | ${r.verdict} | ${r.merge ? "する" : "しない"} | ${why || (r.merge ? "—" : "dry-run")} |`,
      );
    }
    return;
  }
  const env = process.env;
  // 読めない入力は空として扱う（＝人が見る側へ倒れる）
  let deps = [];
  try {
    const parsed = JSON.parse(env.DEPS_JSON || "[]");
    if (Array.isArray(parsed)) deps = parsed;
  } catch {
    deps = [];
  }
  let files = [];
  try {
    files = readFileSync(env.FILES_PATH, "utf8").split("\n").filter(Boolean);
  } catch {
    files = [];
  }
  const checks = { check: env.CI_CHECK ?? "", secrets: env.CI_SECRETS ?? "" };
  const mode = env.AUTOMERGE_MODE === "on" ? "on" : "dry-run";
  const repo = env.GITHUB_REPOSITORY ?? "";
  const result = decide({
    repo,
    author: env.PR_AUTHOR,
    actor: env.PR_ACTOR,
    deps,
    files,
    checks,
    mode,
  });
  const summary = renderSummary(result, {
    checks,
    mode,
    pr: env.PR_NUMBER,
    repo,
  });
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (env.COMMENT_PATH)
    writeFileSync(env.COMMENT_PATH, `<!-- dependabot-policy -->\n${summary}`);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      `verdict=${result.verdict}\nmerge=${result.merge}\nmode=${mode}\n`,
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
