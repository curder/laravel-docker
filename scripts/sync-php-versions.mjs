#!/usr/bin/env node
/**
 * Sync the latest PHP patch releases from hub.docker.com/_/php into this repo.
 *
 * Usage:
 *   node scripts/sync-php-versions.mjs            # dry-run, print plan only
 *   node scripts/sync-php-versions.mjs --write    # update versions.json, Dockerfiles, README.md
 *   node scripts/sync-php-versions.mjs --check    # offline consistency check (PR gate)
 *
 * Rules:
 *   1. Only plain alpine tags like `8.5.11-alpine` / `8.5.12RC1-alpine` (same as Dockerfile FROM)
 *   2. Highest patch per branch; stable beats RC (8.5.12 > 8.5.12RC1)
 *   3. Target tag must exist and include amd64 + arm64 (packages.yml publishes both)
 *   4. In versions.json tags, replace the entry equal to the old version; aliases like latest/stable never change
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const MODE = resolveMode(process.argv);
const QUIET = process.argv.includes('--quiet');
const REPORT_PATH = resolveArgValue(process.argv, '--report');

const HUB = 'https://hub.docker.com/v2/repositories/library/php/tags';
const REQUIRED_PLATFORMS = ['amd64', 'arm64'];
const PLAIN_TAG = /^(\d+)\.(\d+)\.(\d+)(?:RC(\d+))?-alpine$/;
const IS_RC = /RC\d+$/i;
const ALIAS_TAG = /^(?:latest|stable|\d+\.\d+)$/;
const ALPINE_SUFFIX = '-alpine';

const log = (...args) => QUIET || console.log(...args);
const warn = (msg) => console.warn(`⚠️  ${msg}`);

// ---------------------------------------------------------------- Helpers

function compareRank(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] === b[1]) return 0;
  return a[1] > b[1] ? 1 : -1;
}

function dockerfilePath(dir) {
  return join(ROOT, dir, 'Dockerfile');
}

function renderDockerfile(entry, nextVersion) {
  const path = dockerfilePath(entry.dir);
  const source = readFileSync(path, 'utf8');
  if (!/^FROM php:\S*-alpine\s*$/m.test(source)) {
    throw new Error(`${entry.dir}/Dockerfile 的 FROM 行不是 *-alpine，脚本不做自动改写`);
  }
  return { path, before: source, after: source.replace(/^FROM php:\S+-alpine\s*$/m, `FROM php:${nextVersion}-alpine`) };
}

/**
 * Published tags are lowercase (8.4.27RC1 -> 8.4.27rc1), while Dockerfile FROM
 * must keep the official casing (php:8.4.27RC1-alpine) or the pull fails.
 */
function publishedTag(version) {
  return version.toLowerCase();
}

function renderReadme(readme, entry, nextVersion) {
  const from = entry.version;
  let replaced = false;

  // README rows look like `| 8.5.11 | 8.5.11 | amd64/arm64 | ✅ Everything |`:
  // column 1 is the lowercase published tag, column 2 is the PHP version.
  // Match only rows whose column 2 equals the old version to avoid touching examples.
  const lines = readme.split('\n').map((line) => {
    if (replaced) return line;

    const cells = line.split('|');
    if (cells.length < 4) return line;
    if (cells[2].trim() !== from) return line;

    replaced = true;
    cells[1] = padCell(cells[1], publishedTag(nextVersion));
    cells[2] = padCell(cells[2], nextVersion);
    return cells.join('|');
  });

  if (!replaced) {
    throw new Error(`README.md 中找不到 PHP version 列为「${from}」的表格行`);
  }
  return lines.join('\n');
}

/** Pad a cell to its original width; grow it when the new version is longer. */
function padCell(rawCell, value) {
  const body = ` ${value} `;
  return body.length >= rawCell.length ? body : body + ' '.repeat(rawCell.length - body.length);
}

function readJson(path) {
  const raw = readFileSync(path, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`${path} 不是合法 JSON（${error.message}）`);
  }
}

function resolveMode(argv) {
  if (argv.includes('--check')) return 'check';
  if (argv.includes('--write')) return 'write';
  return 'dry-run';
}

/** Read the value of a `--flag value` argument. */
function resolveArgValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index === -1 ? null : (argv[index + 1] ?? null);
}

/** Write a machine-readable change report for workflow commit/PR titles. */
function writeReport({ changes, unmanaged }) {
  if (!REPORT_PATH) return;
  writeFileSync(REPORT_PATH, `${JSON.stringify({ changes, unmanaged }, null, 2)}\n`);
  log(`📝 变更报告已写入 ${REPORT_PATH}`);
}

/** Whether tags include latest/stable (aliases must point to stable releases). */
function keepsStableAlias(entry) {
  return entry.tags.some((tag) => tag === 'latest' || tag === 'stable');
}

/**
 * Pick the target version for a tracked branch.
 * - trackRc: true  -> follow any new version (including RC)
 * - trackRc: false -> follow stable releases only
 * - untracked branch -> report stable releases so a directory can be added manually
 */
function planForBranch(entry, candidates) {
  if (!entry) {
    const stable = candidates.find((candidate) => !IS_RC.test(candidate.version));
    return stable ? { unmanaged: stable.version } : null;
  }

  // Prefer explicit trackRc config; branches with a latest/stable alias default to stable.
  const keepsStableAlias = entry.tags.some((tag) => tag === 'latest' || tag === 'stable');
  const trackRc = entry.trackRc ?? !keepsStableAlias;
  const target = candidates.find((candidate) => trackRc || !IS_RC.test(candidate.version));
  if (!target || target.version === entry.version) return null;
  return { entry, nextVersion: target.version };
}

// ---------------------------------------------------------------- Docker Hub

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function hub(query, tries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const response = await fetch(`${HUB}?${query}`, { headers: { Accept: 'application/json' } });
      if (response.ok) return await response.json();
      lastError = new Error(`Docker Hub 返回 ${response.status}`);
      if (response.status !== 429 && response.status < 500) break;
    } catch (error) {
      lastError = error;
    }
    await sleep(800 * attempt * attempt);
  }
  throw lastError ?? new Error('Docker Hub 请求失败');
}

const MAX_BRANCH_PAGES = 5;

/** Parse plain alpine candidate versions from a page of tag results. */
function parsePlainTags(results) {
  const candidates = [];
  for (const tag of results ?? []) {
    const matched = tag.name.match(PLAIN_TAG);
    if (!matched) continue;

    const [, major, minor, patch, , rc] = matched;
    candidates.push({
      branch: `${major}.${minor}`,
      version: tag.name.slice(0, -ALPINE_SUFFIX.length),
      rank: [Number(patch), rc ? Number(rc) : Infinity],
    });
  }
  return candidates;
}

/**
 * Fetch plain alpine tags for a name filter, page by page.
 * Docker Hub name matching is fuzzy (`name=8.5.` returns fpm/cli/zts too), and
 * a major release can push older patches past the first 100 results.
 * Default to the first page; pass `pages` to fetch more when needed.
 */
async function fetchCandidates(query, { pages = 1, enough } = {}) {
  const found = new Map();
  for (let page = 1; page <= pages; page += 1) {
    const data = await hub(`${query}&page=${page}`);
    const results = data.results ?? [];
    for (const candidate of parsePlainTags(results)) {
      if (!found.has(candidate.version)) found.set(candidate.version, candidate);
    }
    // Short page means the end; stop early once enough candidates are found.
    if (results.length < 100) break;
    if (enough && enough([...found.values()])) break;
  }
  return [...found.values()];
}

/**
 * Collect candidates per branch in descending order.
 *
 * 1. Recent window (first page of global `-alpine`): discovers new upstream
 *    branches; its list is incomplete and only used to report untracked branches.
 * 2. Tracked branches: page through each `8.5.` prefix so patches pushed out
 *    by a major release are not missed (8.5.13 was missed this way in 2026-11).
 */
async function latestPerBranch(entries) {
  const branches = new Map();
  const add = (candidate) => {
    if (!branches.has(candidate.branch)) branches.set(candidate.branch, []);
    branches.get(candidate.branch).push(candidate);
  };

  const recent = await fetchCandidates(
    `page_size=100&name=${ALPINE_SUFFIX}&ordering=last_updated`,
  );
  recent.forEach(add);

  for (const entry of entries) {
    const candidates = await fetchCandidates(
      `page_size=100&name=${encodeURIComponent(`${entry.php}.`)}&ordering=last_updated`,
      {
        pages: MAX_BRANCH_PAGES,
        // Two stable candidates are enough to choose the best.
        enough: (list) => list.filter((item) => !IS_RC.test(item.version)).length >= 2,
      },
    );
    candidates.forEach(add);
  }

  for (const [branch, candidates] of branches) {
    const unique = new Map(candidates.map((candidate) => [candidate.version, candidate]));
    branches.set(
      branch,
      [...unique.values()].sort((a, b) => compareRank(b.rank, a.rank)),
    );
  }
  return branches;
}

/** Confirm the exact tag exists and return its missing required platforms (list search is fuzzy). */
async function inspectTag(version) {
  const name = `${version}${ALPINE_SUFFIX}`;
  const data = await hub(`page_size=10&name=${encodeURIComponent(name)}`);
  const hit = (data.results ?? []).find((tag) => tag.name === name);
  if (!hit) return null;

  const platforms = new Set((hit.images ?? []).map((image) => image.architecture));
  return {
    missing: REQUIRED_PLATFORMS.filter((platform) => !platforms.has(platform)),
  };
}

// ---------------------------------------------------------------- --check

async function runCheck() {
  const entries = readJson(join(ROOT, 'versions.json'));
  const problems = [];
  let readme = readFileSync(join(ROOT, 'README.md'), 'utf8');

  for (const entry of entries) {
    const path = dockerfilePath(entry.dir);
    if (!existsSync(path)) {
      problems.push(`${entry.dir}/Dockerfile 不存在`);
      continue;
    }

    const source = readFileSync(path, 'utf8');
    const matched = source.match(/^FROM php:(\S+?)(-alpine)?\s*$/m);
    if (!matched) {
      problems.push(`${entry.dir}/Dockerfile 缺少可识别的 FROM 行`);
    } else if (matched[1] !== entry.version) {
      problems.push(`${entry.dir}/Dockerfile 是 ${matched[1]}，versions.json 是 ${entry.version}`);
    }

    if (!entry.tags.includes(publishedTag(entry.version))) {
      problems.push(
        `${entry.php} 的 tags 中没有发布 tag ${publishedTag(entry.version)}（发布 tag 需小写）`,
      );
    }
    for (const tag of entry.tags) {
      if (tag !== publishedTag(entry.version) && !ALIAS_TAG.test(tag)) {
        problems.push(`${entry.php} 含未知 tag 别名 "${tag}"（应为 latest/stable/主版本.次版本）`);
      }
    }
    if (typeof entry.trackRc !== 'boolean') {
      problems.push(`${entry.php} 缺少布尔字段 trackRc（是否跟随 RC 版本）`);
    }
    if (entry.trackRc === false && IS_RC.test(entry.version)) {
      problems.push(`${entry.php} 声明不跟随 RC，但当前版本是 ${entry.version}`);
    }
    if (!entry.tags.some((tag) => tag === 'latest' || tag === 'stable')) {
      log(`ℹ️  ${entry.php} 只提供版本 tag，无 latest/stable 别名`);
    }
    if (keepsStableAlias(entry) && IS_RC.test(entry.version)) {
      problems.push(`${entry.php} 的 stable/latest 别名指向预发布版 ${entry.version}`);
    }

    try {
      readme = renderReadme(readme, entry, entry.version);
    } catch {
      problems.push(`README.md 缺少「| ${entry.version} | ${entry.version} |」行`);
    }
  }

  if (problems.length) {
    for (const problem of problems) console.error(`❌ ${problem}`);
    console.error(`\n共 ${problems.length} 处不一致，请运行 --write 修复，或手工对齐。`);
    process.exitCode = 1;
    return;
  }
  log(`✅ ${entries.length} 个分支的 versions.json / Dockerfile / README.md 一致`);
}

// ---------------------------------------------------------------- dry-run / write

async function runSync() {
  const entriesPath = join(ROOT, 'versions.json');
  const entries = readJson(entriesPath);
  const readmePath = join(ROOT, 'README.md');
  let readme = readFileSync(readmePath, 'utf8');

  const branches = await latestPerBranch(entries);
  const entriesByBranch = new Map(entries.map((entry) => [entry.php, entry]));
  const plans = [];
  const unmanaged = [];

  // 1) Plan upgrades per branch (and report untracked branches).
  for (const [branch, candidates] of branches) {
    const plan = planForBranch(entriesByBranch.get(branch), candidates);
    if (!plan) continue;

    if (plan.unmanaged) {
      unmanaged.push(`${branch}（最新正式版 ${plan.unmanaged}）`);
      continue;
    }

    const { entry, nextVersion } = plan;
    let info;
    try {
      info = await inspectTag(nextVersion);
    } catch (error) {
      warn(`校验 ${nextVersion}${ALPINE_SUFFIX} 失败：${error.message}，本轮跳过 ${branch}`);
      continue;
    }
    if (!info) {
      warn(`${nextVersion}${ALPINE_SUFFIX} 在 Docker Hub 未确认，本轮跳过 ${branch}`);
      continue;
    }
    if (info.missing.length) {
      warn(`${nextVersion}${ALPINE_SUFFIX} 缺平台 ${info.missing.join(', ')}，本轮跳过 ${branch}`);
      continue;
    }

    plans.push({ entry, from: entry.version, nextVersion });
  }

  if (!plans.length) {
    log('✅ 所有分支已是最新');
  }

  // 2) Render updates.
  for (const { entry, nextVersion } of plans) {
    const dockerfile = renderDockerfile(entry, nextVersion);
    const nextReadme = renderReadme(readme, entry, nextVersion);

    if (MODE === 'write') {
      writeFileSync(dockerfile.path, dockerfile.after);
      readme = nextReadme;
      entry.tags = entry.tags.map((tag) =>
        tag === publishedTag(entry.version) ? publishedTag(nextVersion) : tag,
      );
      entry.version = nextVersion;
    } else {
      log(`[dry-run] ${entry.dir}: ${entry.version} → ${nextVersion}`);
    }
  }

  if (MODE === 'write' && plans.length) {
    writeFileSync(readmePath, readme);
    writeFileSync(entriesPath, `${JSON.stringify(entries, null, 2)}\n`);
    log(`✅ 已更新 ${plans.map(({ entry, nextVersion }) => `${entry.php} → ${nextVersion}`).join(', ')}`);
  }

  // 2.5) Machine-readable report with this run's changes.
  writeReport({
    changes: plans.map(({ entry, from, nextVersion }) => ({
      php: entry.php,
      dir: entry.dir,
      from,
      to: nextVersion,
    })),
    unmanaged,
  });

  // 3) Emit Actions summary and warnings.
  const summary = [
    plans.length
      ? `### 已同步\n${plans
          .map(
            ({ entry, from, nextVersion }) =>
              `- PHP ${entry.php}: \`${from}\` → \`${nextVersion}\`（${entry.dir}/Dockerfile、README.md、versions.json）`,
          )
          .join('\n')}`
      : '### 无版本变化',
    unmanaged.length
      ? `\n### 需要人工添加目录\n上游已发布正式版但本仓库未添加目录：${unmanaged
          .map((item) => `\`${item}\``)
          .join('、')}\n请新增对应目录 + Dockerfile，并在 \`versions.json\` 补一条记录。`
      : '',
  ].join('\n');

  if (process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`, { flag: 'a' });
  }
  for (const item of unmanaged) {
    console.warn(`::warning::上游已有正式版但本仓库未管理：${item}，需要人工添加目录`);
  }

  if (!QUIET) console.log(`\n${summary}`);
}

// ---------------------------------------------------------------- Entry

try {
  if (MODE === 'check') await runCheck();
  else await runSync();
} catch (error) {
  console.error(`❌ ${error.message}`);
  process.exitCode = 2;
}
