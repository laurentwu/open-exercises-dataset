import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const GITHUB_API = "https://api.github.com";
const GITEE_API = "https://gitee.com/api/v5";
const DEFAULT_MAX_ASSET_SIZE = 100 * 1024 * 1024;
const PER_PAGE = 100;
const OVERSIZED_HEADER = "以下附件超过 Gitee 单个附件 100 MB 的限制，请从 GitHub 下载：";

function sanitizeUrl(rawUrl) {
  const url = new URL(rawUrl);
  url.searchParams.delete("access_token");
  return url.toString();
}

function redact(text, tokens) {
  let out = text;
  for (const token of tokens) {
    if (!token) continue;
    out = out.replaceAll(token, "[redacted]");
    const encoded = encodeURIComponent(token);
    if (encoded !== token) out = out.replaceAll(encoded, "[redacted]");
  }
  return out;
}

async function httpError(method, rawUrl, res, tokens) {
  const safeUrl = redact(sanitizeUrl(rawUrl), tokens);
  const detail = redact(await res.text(), tokens).slice(0, 500);
  return new Error(`${method} ${safeUrl} returned ${res.status}${detail ? `: ${detail}` : ""}`);
}

async function send(fetchFn, method, url, init, tokens) {
  try {
    return await fetchFn(url, { ...init, method });
  } catch (err) {
    const detail = redact(err instanceof Error ? err.message : String(err), tokens);
    throw new Error(`${method} ${redact(sanitizeUrl(url), tokens)} failed: ${detail}`);
  }
}

function githubHeaders(token, accept) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "open-exercises-dataset-gitee-sync",
  };
}

function hasReleaseId(data) {
  return Boolean(data && typeof data === "object" && data.id !== undefined && data.id !== null && data.id !== "");
}

async function listGithubReleases(fetchFn, github, tokens) {
  const headers = githubHeaders(github.token, "application/vnd.github+json");
  const releases = [];
  for (let page = 1; ; page++) {
    const url = `${GITHUB_API}/repos/${github.repo}/releases?per_page=${PER_PAGE}&page=${page}`;
    const res = await send(fetchFn, "GET", url, { headers }, tokens);
    if (!res.ok) throw await httpError("GET", url, res, tokens);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error(`GET ${sanitizeUrl(url)} returned unexpected payload`);
    releases.push(...batch);
    if (batch.length < PER_PAGE) break;
  }
  return releases;
}

async function getGiteeRelease(fetchFn, gitee, tag, tokens) {
  const url = `${GITEE_API}/repos/${gitee.repo}/releases/tags/${encodeURIComponent(tag)}?access_token=${encodeURIComponent(gitee.token)}`;
  const res = await send(fetchFn, "GET", url, {}, tokens);
  if (res.status === 404) return null;
  if (!res.ok) throw await httpError("GET", url, res, tokens);
  const text = await res.text();
  if (!text.trim()) return null;
  const data = JSON.parse(text);
  return hasReleaseId(data) ? data : null;
}

async function createGiteeRelease(fetchFn, gitee, fields, tokens) {
  const url = `${GITEE_API}/repos/${gitee.repo}/releases`;
  const body = new URLSearchParams({
    access_token: gitee.token,
    tag_name: fields.tag_name,
    name: fields.name,
    body: fields.body,
    prerelease: String(fields.prerelease),
    target_commitish: fields.target_commitish,
  });
  const res = await send(fetchFn, "POST", url, { body }, tokens);
  if (!res.ok) throw await httpError("POST", url, res, tokens);
  const data = await res.json();
  if (!hasReleaseId(data)) throw new Error(`POST ${sanitizeUrl(url)} returned release without id`);
  return data;
}

async function updateGiteeRelease(fetchFn, gitee, id, fields, tokens) {
  const url = `${GITEE_API}/repos/${gitee.repo}/releases/${encodeURIComponent(String(id))}`;
  const body = new URLSearchParams({
    access_token: gitee.token,
    tag_name: fields.tag_name,
    name: fields.name,
    body: fields.body,
    prerelease: String(fields.prerelease),
  });
  const res = await send(fetchFn, "PATCH", url, { body }, tokens);
  if (!res.ok) throw await httpError("PATCH", url, res, tokens);
  await res.arrayBuffer();
}

async function listGiteeAttachFiles(fetchFn, gitee, releaseId, tokens) {
  const files = [];
  for (let page = 1; ; page++) {
    const url = `${GITEE_API}/repos/${gitee.repo}/releases/${encodeURIComponent(String(releaseId))}/attach_files?access_token=${encodeURIComponent(gitee.token)}&page=${page}&per_page=${PER_PAGE}`;
    const res = await send(fetchFn, "GET", url, {}, tokens);
    if (!res.ok) throw await httpError("GET", url, res, tokens);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error(`GET ${sanitizeUrl(url)} returned unexpected payload`);
    files.push(...batch);
    if (batch.length < PER_PAGE) break;
  }
  return files;
}

async function downloadGithubAsset(fetchFn, github, tag, asset, tokens) {
  const url = `${GITHUB_API}/repos/${github.repo}/releases/assets/${encodeURIComponent(String(asset.id))}`;
  const headers = githubHeaders(github.token, "application/octet-stream");
  const res = await send(fetchFn, "GET", url, { headers }, tokens);
  if (!res.ok) throw await httpError("GET", url, res, tokens);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.byteLength !== asset.size) {
    throw new Error(`asset ${tag}/${asset.name} size mismatch: expected ${asset.size}, got ${bytes.byteLength}`);
  }
  if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:")) {
    const expected = asset.digest.slice("sha256:".length).toLowerCase();
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected) {
      throw new Error(`asset ${tag}/${asset.name} sha256 mismatch: expected ${expected}, got ${actual}`);
    }
  }
  return bytes;
}

async function uploadGiteeAttachFile(fetchFn, gitee, releaseId, name, bytes, tokens) {
  const url = `${GITEE_API}/repos/${gitee.repo}/releases/${encodeURIComponent(String(releaseId))}/attach_files`;
  const form = new FormData();
  form.append("access_token", gitee.token);
  form.append("file", new Blob([bytes]), name);
  const res = await send(fetchFn, "POST", url, { body: form }, tokens);
  if (!res.ok) throw await httpError("POST", url, res, tokens);
  await res.arrayBuffer();
}

async function deleteGiteeAttachFile(fetchFn, gitee, releaseId, fileId, tokens) {
  const url = `${GITEE_API}/repos/${gitee.repo}/releases/${encodeURIComponent(String(releaseId))}/attach_files/${encodeURIComponent(String(fileId))}?access_token=${encodeURIComponent(gitee.token)}`;
  const res = await send(fetchFn, "DELETE", url, {}, tokens);
  if (!res.ok) throw await httpError("DELETE", url, res, tokens);
  await res.arrayBuffer();
}

function oversizedLine(asset) {
  return `- [${asset.name}](${asset.browser_download_url})`;
}

function formatBody(release, oversized) {
  const parts = [];
  const body = (release.body ?? "").replace(/\r\n/g, "\n").trim();
  if (body) parts.push(body);
  if (oversized.length > 0) {
    parts.push(`${OVERSIZED_HEADER}\n\n${oversized.map(oversizedLine).join("\n")}`);
  }
  parts.push(`同步自 GitHub：${release.html_url}`);
  return parts.join("\n\n");
}

function compareCreatedAt(a, b) {
  const diff = Date.parse(a.created_at) - Date.parse(b.created_at);
  if (diff !== 0 && !Number.isNaN(diff)) return diff;
  return String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""));
}

function plural(n, word) {
  return `${n} ${n === 1 ? word : `${word}s`}`;
}

export async function syncReleases({
  github,
  gitee,
  fetch = globalThis.fetch,
  log = console.log,
  maxAssetSize = DEFAULT_MAX_ASSET_SIZE,
}) {
  const tokens = [github.token, gitee.token];
  const actions = [];
  const record = (action) => {
    actions.push(action);
    log(action);
  };

  const allReleases = await listGithubReleases(fetch, github, tokens);
  const releases = allReleases.filter((r) => !r.draft).sort(compareCreatedAt);

  for (const release of releases) {
    const tag = release.tag_name;
    const uploadedAssets = (release.assets ?? []).filter((a) => a.state === "uploaded");
    const uploadable = uploadedAssets.filter((a) => a.size <= maxAssetSize);
    const oversized = uploadedAssets.filter((a) => a.size > maxAssetSize);

    const desiredName = (release.name ?? "").trim() || tag;
    const desiredBody = formatBody(release, oversized);
    const desiredPrerelease = Boolean(release.prerelease);

    const existing = await getGiteeRelease(fetch, gitee, tag, tokens);
    const previousBody = (existing?.body ?? "").replace(/\r\n/g, "\n");
    let releaseId;

    if (!existing) {
      const created = await createGiteeRelease(
        fetch,
        gitee,
        {
          tag_name: tag,
          name: desiredName,
          body: desiredBody,
          prerelease: desiredPrerelease,
          target_commitish: release.target_commitish || "main",
        },
        tokens,
      );
      releaseId = created.id;
      record(`created ${tag}`);
    } else {
      releaseId = existing.id;
      const drifted =
        (existing.name ?? "") !== desiredName ||
        previousBody !== desiredBody ||
        Boolean(existing.prerelease) !== desiredPrerelease;
      if (drifted) {
        await updateGiteeRelease(
          fetch,
          gitee,
          releaseId,
          {
            tag_name: tag,
            name: desiredName,
            body: desiredBody,
            prerelease: desiredPrerelease,
          },
          tokens,
        );
        record(`updated ${tag}`);
      }
    }

    const prevOversized = previousBody.includes(OVERSIZED_HEADER) ? previousBody.slice(previousBody.indexOf(OVERSIZED_HEADER)) : "";
    for (const asset of oversized) {
      if (!prevOversized.includes(oversizedLine(asset))) {
        record(`linked ${tag}/${asset.name}`);
      }
    }

    const giteeFiles = existing ? await listGiteeAttachFiles(fetch, gitee, releaseId, tokens) : [];
    const byName = new Map();
    for (const file of giteeFiles) {
      const list = byName.get(file.name) ?? [];
      list.push(file);
      byName.set(file.name, list);
    }

    const uploadableNames = new Set(uploadable.map((a) => a.name));

    for (const asset of uploadable) {
      const matches = byName.get(asset.name) ?? [];
      const sameSize = matches.find((f) => f.size != null && Number(f.size) === asset.size);
      if (sameSize) {
        for (const extra of matches) {
          if (extra.id !== sameSize.id) {
            await deleteGiteeAttachFile(fetch, gitee, releaseId, extra.id, tokens);
            record(`deleted ${tag}/${extra.name}`);
          }
        }
        continue;
      }
      const bytes = await downloadGithubAsset(fetch, github, tag, asset, tokens);
      for (const stale of matches) {
        await deleteGiteeAttachFile(fetch, gitee, releaseId, stale.id, tokens);
      }
      await uploadGiteeAttachFile(fetch, gitee, releaseId, asset.name, bytes, tokens);
      record(`${matches.length > 0 ? "replaced" : "uploaded"} ${tag}/${asset.name}`);
    }

    for (const file of giteeFiles) {
      if (!uploadableNames.has(file.name)) {
        await deleteGiteeAttachFile(fetch, gitee, releaseId, file.id, tokens);
        record(`deleted ${tag}/${file.name}`);
      }
    }
  }

  log(`synced ${plural(releases.length, "release")}, ${plural(actions.length, "action")}`);
  return actions;
}

async function main() {
  const required = ["GITHUB_REPOSITORY", "GITHUB_TOKEN", "GITEE_REPO", "GITEE_TOKEN"];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`missing required environment variables: ${missing.join(", ")}`);
  }
  await syncReleases({
    github: { repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN },
    gitee: { repo: process.env.GITEE_REPO, token: process.env.GITEE_TOKEN },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const tokens = [process.env.GITHUB_TOKEN, process.env.GITEE_TOKEN];
    const message = redact(err instanceof Error ? err.message : String(err), tokens).replace(/\s+/g, " ").trim();
    console.error(message);
    process.exit(1);
  });
}
