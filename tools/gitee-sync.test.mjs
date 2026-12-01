import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { syncReleases } from "./gitee-sync.mjs";

const REPO = "laurentwu/open-exercises-dataset";
const GH_TOKEN = "ghp_super_secret_github_token_123";
const GITEE_TOKEN = "gitee_super_secret_token_456";
const SCRIPT = join(import.meta.dirname, "gitee-sync.mjs");

function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function makeAsset({ id = 1, name = "dataset.zip", bytes = Buffer.from("zip-bytes"), state = "uploaded", digest = sha256(bytes), size = bytes.byteLength } = {}) {
  return {
    id,
    name,
    size,
    state,
    digest,
    browser_download_url: `https://github.com/${REPO}/releases/download/v1.0.0/${name}`,
  };
}

function makeRelease({
  tag_name = "v1.0.0",
  name = "Release 1.0.0",
  body = "First release.",
  draft = false,
  prerelease = false,
  target_commitish = "main",
  created_at = "2026-01-01T00:00:00Z",
  html_url = `https://github.com/${REPO}/releases/tag/${tag_name}`,
  assets = [],
} = {}) {
  return { tag_name, name, body, draft, prerelease, target_commitish, created_at, html_url, assets };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function createFakeFetch({
  githubPages = [[]],
  assetBytes = {},
  giteeReleases = {},
  giteeAttachFiles = {},
  giteeTagResponses = {},
  overrides = [],
} = {}) {
  const calls = [];
  let nextReleaseId = 500;
  let nextFileId = 900;

  async function fakeFetch(rawUrl, init = {}) {
    const method = (init.method ?? "GET").toUpperCase();
    const url = new URL(rawUrl);
    const entry = { method, url: rawUrl, pathname: url.pathname, searchParams: Object.fromEntries(url.searchParams.entries()), headers: init.headers ?? {} };
    if (init.body instanceof FormData) {
      const file = init.body.get("file");
      entry.form = {
        access_token: init.body.get("access_token"),
        fileName: file?.name ?? null,
        fileBytes: file ? Buffer.from(await file.arrayBuffer()) : null,
      };
    } else if (init.body instanceof URLSearchParams) {
      entry.params = Object.fromEntries(init.body.entries());
    }
    calls.push(entry);

    for (const handler of overrides) {
      const result = await handler(entry, url);
      if (result) return result;
    }

    if (url.origin === "https://api.github.com") {
      if (method === "GET" && url.pathname === `/repos/${REPO}/releases`) {
        const page = Number(url.searchParams.get("page") ?? "1");
        return jsonResponse(githubPages[page - 1] ?? []);
      }
      const assetMatch = url.pathname.match(new RegExp(`^/repos/${REPO}/releases/assets/(\\d+)$`));
      if (method === "GET" && assetMatch) {
        const bytes = assetBytes[assetMatch[1]];
        if (bytes === undefined) return new Response("not found", { status: 404 });
        return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
    }

    if (url.origin === "https://gitee.com") {
      const tagMatch = url.pathname.match(new RegExp(`^/api/v5/repos/${REPO}/releases/tags/(.+)$`));
      if (method === "GET" && tagMatch) {
        const tag = decodeURIComponent(tagMatch[1]);
        if (Object.hasOwn(giteeTagResponses, tag)) return giteeTagResponses[tag]();
        const existing = giteeReleases[tag];
        return existing ? jsonResponse(existing) : new Response("Not Found", { status: 404 });
      }
      if (method === "POST" && url.pathname === `/api/v5/repos/${REPO}/releases`) {
        const id = nextReleaseId++;
        const created = {
          id,
          tag_name: entry.params.tag_name,
          name: entry.params.name,
          body: entry.params.body,
          prerelease: entry.params.prerelease === "true",
          target_commitish: entry.params.target_commitish,
        };
        giteeReleases[created.tag_name] = created;
        giteeAttachFiles[id] = [];
        return jsonResponse(created, 201);
      }
      const patchMatch = url.pathname.match(new RegExp(`^/api/v5/repos/${REPO}/releases/(\\d+)$`));
      if (method === "PATCH" && patchMatch) {
        const id = Number(patchMatch[1]);
        const target = Object.values(giteeReleases).find((r) => r.id === id);
        if (target) {
          target.tag_name = entry.params.tag_name;
          target.name = entry.params.name;
          target.body = entry.params.body;
          target.prerelease = entry.params.prerelease === "true";
        }
        return jsonResponse(target ?? { id });
      }
      const listFilesMatch = url.pathname.match(new RegExp(`^/api/v5/repos/${REPO}/releases/(\\d+)/attach_files$`));
      if (method === "GET" && listFilesMatch) {
        const id = Number(listFilesMatch[1]);
        const all = giteeAttachFiles[id] ?? [];
        const page = Number(url.searchParams.get("page") ?? "1");
        const perPage = Number(url.searchParams.get("per_page") ?? "100");
        return jsonResponse(all.slice((page - 1) * perPage, page * perPage));
      }
      if (method === "POST" && listFilesMatch) {
        const id = Number(listFilesMatch[1]);
        const uploaded = { id: nextFileId++, name: entry.form.fileName, size: entry.form.fileBytes.byteLength };
        giteeAttachFiles[id] = [...(giteeAttachFiles[id] ?? []), uploaded];
        return jsonResponse(uploaded, 201);
      }
      const deleteFileMatch = url.pathname.match(new RegExp(`^/api/v5/repos/${REPO}/releases/(\\d+)/attach_files/(\\d+)$`));
      if (method === "DELETE" && deleteFileMatch) {
        const releaseId = Number(deleteFileMatch[1]);
        const fileId = Number(deleteFileMatch[2]);
        giteeAttachFiles[releaseId] = (giteeAttachFiles[releaseId] ?? []).filter((f) => f.id !== fileId);
        return new Response(null, { status: 204 });
      }
    }

    throw new Error(`unhandled request: ${method} ${rawUrl}`);
  }

  return { fetch: fakeFetch, calls };
}

function runSync(fake, extra = {}) {
  const logs = [];
  const promise = syncReleases({
    github: { repo: REPO, token: GH_TOKEN },
    gitee: { repo: REPO, token: GITEE_TOKEN },
    fetch: fake.fetch,
    log: (line) => logs.push(line),
    ...extra,
  });
  return promise.then((actions) => ({ actions, logs }));
}

test("a missing Gitee release is created and its asset is downloaded and uploaded as multipart", async () => {
  const payload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
  const asset = makeAsset({ id: 42, name: "open-exercises-dataset-v1.0.0.zip", bytes: payload });
  const release = makeRelease({
    tag_name: "v1.0.0",
    name: "Dataset v1.0.0",
    body: "  Release notes.\n",
    prerelease: true,
    target_commitish: "release-branch",
    assets: [asset],
  });
  const fake = createFakeFetch({ githubPages: [[release]], assetBytes: { 42: payload } });

  const { actions, logs } = await runSync(fake);

  assert.deepEqual(actions, ["created v1.0.0", "uploaded v1.0.0/open-exercises-dataset-v1.0.0.zip"]);
  assert.deepEqual(logs, [
    "created v1.0.0",
    "uploaded v1.0.0/open-exercises-dataset-v1.0.0.zip",
    "synced 1 release, 2 actions",
  ]);

  const ghList = fake.calls.find((c) => c.pathname === `/repos/${REPO}/releases`);
  assert.equal(ghList.headers.Authorization, `Bearer ${GH_TOKEN}`);
  assert.equal(ghList.headers.Accept, "application/vnd.github+json");
  assert.equal(ghList.headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.ok(ghList.headers["User-Agent"]);

  const created = fake.calls.find((c) => c.method === "POST" && c.pathname === `/api/v5/repos/${REPO}/releases`);
  assert.deepEqual(created.params, {
    access_token: GITEE_TOKEN,
    tag_name: "v1.0.0",
    name: "Dataset v1.0.0",
    body: `Release notes.\n\n同步自 GitHub：https://github.com/${REPO}/releases/tag/v1.0.0`,
    prerelease: "true",
    target_commitish: "release-branch",
  });

  const download = fake.calls.find((c) => c.pathname === `/repos/${REPO}/releases/assets/42`);
  assert.equal(download.headers.Accept, "application/octet-stream");
  assert.equal(download.headers.Authorization, `Bearer ${GH_TOKEN}`);

  const upload = fake.calls.find((c) => c.method === "POST" && c.pathname.endsWith("/attach_files"));
  assert.equal(upload.form.access_token, GITEE_TOKEN);
  assert.equal(upload.form.fileName, "open-exercises-dataset-v1.0.0.zip");
  assert.deepEqual(upload.form.fileBytes, payload);
});

test("empty GitHub name, body and target fall back to tag_name, attribution line and main", async () => {
  const release = makeRelease({ tag_name: "v0.1.0", name: "", body: "   ", target_commitish: "" });
  const fake = createFakeFetch({ githubPages: [[release]] });

  const { actions } = await runSync(fake);

  assert.deepEqual(actions, ["created v0.1.0"]);
  const created = fake.calls.find((c) => c.method === "POST" && c.pathname === `/api/v5/repos/${REPO}/releases`);
  assert.equal(created.params.name, "v0.1.0");
  assert.equal(created.params.body, `同步自 GitHub：https://github.com/${REPO}/releases/tag/v0.1.0`);
  assert.equal(created.params.target_commitish, "main");
});

test("a release already matching on Gitee causes no POST, PATCH or DELETE", async () => {
  const bytes = Buffer.from("apk-data");
  const asset = makeAsset({ id: 7, name: "app.apk", bytes });
  const release = makeRelease({ tag_name: "fitness-agent-0.1.35", name: "v0.1.35", body: "Notes", assets: [asset] });
  const expectedBody = `Notes\n\n同步自 GitHub：https://github.com/${REPO}/releases/tag/fitness-agent-0.1.35`;
  const fake = createFakeFetch({
    githubPages: [[release]],
    giteeReleases: {
      "fitness-agent-0.1.35": {
        id: 10,
        tag_name: "fitness-agent-0.1.35",
        name: "v0.1.35",
        body: expectedBody,
        prerelease: false,
        assets: [{ name: "Source code (zip)", size: 9999 }],
      },
    },
    giteeAttachFiles: { 10: [{ id: 101, name: "app.apk", size: bytes.byteLength }] },
  });

  const { actions, logs } = await runSync(fake);

  assert.deepEqual(actions, []);
  assert.deepEqual(logs, ["synced 1 release, 0 actions"]);
  assert.deepEqual(
    fake.calls.filter((c) => ["POST", "PATCH", "DELETE"].includes(c.method)),
    [],
  );
});

test("name, body or prerelease drift is PATCHed on Gitee", async () => {
  const r1 = makeRelease({ tag_name: "v1.0.0", name: "New Name", body: "Same", created_at: "2026-01-01T00:00:00Z" });
  const r2 = makeRelease({ tag_name: "v1.1.0", name: "Same", body: "Updated body", created_at: "2026-01-02T00:00:00Z" });
  const r3 = makeRelease({ tag_name: "v1.2.0", name: "Same", body: "Same", prerelease: true, created_at: "2026-01-03T00:00:00Z" });
  const fake = createFakeFetch({
    githubPages: [[r1, r2, r3]],
    giteeReleases: {
      "v1.0.0": { id: 1, tag_name: "v1.0.0", name: "Old Name", body: `Same\n\n同步自 GitHub：https://github.com/${REPO}/releases/tag/v1.0.0`, prerelease: false },
      "v1.1.0": { id: 2, tag_name: "v1.1.0", name: "Same", body: `Old body\n\n同步自 GitHub：https://github.com/${REPO}/releases/tag/v1.1.0`, prerelease: false },
      "v1.2.0": { id: 3, tag_name: "v1.2.0", name: "Same", body: `Same\n\n同步自 GitHub：https://github.com/${REPO}/releases/tag/v1.2.0`, prerelease: false },
    },
  });

  const { actions } = await runSync(fake);

  assert.deepEqual(actions, ["updated v1.0.0", "updated v1.1.0", "updated v1.2.0"]);
  const patches = fake.calls.filter((c) => c.method === "PATCH");
  assert.equal(patches.length, 3);
  assert.equal(patches[0].params.name, "New Name");
  assert.equal(patches[0].params.target_commitish, undefined);
  assert.match(patches[1].params.body, /^Updated body\n\n同步自 GitHub：/);
  assert.equal(patches[2].params.prerelease, "true");
});

test("an attachment with the wrong size is deleted and re-uploaded and extra Gitee attachments are deleted", async () => {
  const newBytes = Buffer.from("updated-apk-content");
  const keepBytes = Buffer.from("same");
  const release = makeRelease({
    tag_name: "v2.0.0",
    name: "v2.0.0",
    body: "Body",
    assets: [
      makeAsset({ id: 20, name: "app.apk", bytes: newBytes }),
      makeAsset({ id: 21, name: "keep.txt", bytes: keepBytes }),
      makeAsset({ id: 22, name: "incomplete.zip", bytes: Buffer.from("x"), state: "starter" }),
    ],
  });
  const fake = createFakeFetch({
    githubPages: [[release]],
    assetBytes: { 20: newBytes },
    giteeReleases: {
      "v2.0.0": {
        id: 200,
        tag_name: "v2.0.0",
        name: "v2.0.0",
        body: `Body\n\n同步自 GitHub：https://github.com/${REPO}/releases/tag/v2.0.0`,
        prerelease: false,
      },
    },
    giteeAttachFiles: {
      200: [
        { id: 301, name: "app.apk", size: 3 },
        { id: 302, name: "keep.txt", size: keepBytes.byteLength },
        { id: 303, name: "obsolete.zip", size: 50 },
      ],
    },
  });

  const { actions } = await runSync(fake);

  assert.deepEqual(actions, ["replaced v2.0.0/app.apk", "deleted v2.0.0/obsolete.zip"]);
  const mutating = fake.calls.filter((c) => ["DELETE", "POST"].includes(c.method));
  assert.equal(mutating[0].method, "DELETE");
  assert.match(mutating[0].pathname, /\/releases\/200\/attach_files\/301$/);
  assert.equal(mutating[1].method, "POST");
  assert.equal(mutating[1].form.fileName, "app.apk");
  assert.deepEqual(mutating[1].form.fileBytes, newBytes);
  assert.equal(mutating[2].method, "DELETE");
  assert.match(mutating[2].pathname, /\/releases\/200\/attach_files\/303$/);
});

test("an asset over maxAssetSize is linked in the body and not uploaded", async () => {
  const smallBytes = Buffer.from("small");
  const bigAsset = makeAsset({ id: 30, name: "huge.tar.gz", bytes: Buffer.from("12345678901"), size: 11 });
  const smallAsset = makeAsset({ id: 31, name: "small.zip", bytes: smallBytes, digest: null });
  const starterBig = makeAsset({ id: 32, name: "unready.bin", bytes: Buffer.from("12345678901"), size: 11, state: "starter" });
  const release = makeRelease({ tag_name: "v3.0.0", name: "v3.0.0", body: "Notes", assets: [bigAsset, smallAsset, starterBig] });
  const fake = createFakeFetch({ githubPages: [[release]], assetBytes: { 31: smallBytes } });

  const first = await runSync(fake, { maxAssetSize: 10 });

  assert.deepEqual(first.actions, ["created v3.0.0", "linked v3.0.0/huge.tar.gz", "uploaded v3.0.0/small.zip"]);
  const created = fake.calls.find((c) => c.method === "POST" && c.pathname === `/api/v5/repos/${REPO}/releases`);
  assert.equal(
    created.params.body,
    [
      "Notes",
      `以下附件超过 Gitee 单个附件 100 MB 的限制，请从 GitHub 下载：\n\n- [huge.tar.gz](${bigAsset.browser_download_url})`,
      `同步自 GitHub：https://github.com/${REPO}/releases/tag/v3.0.0`,
    ].join("\n\n"),
  );
  assert.equal(fake.calls.some((c) => c.pathname.endsWith("/assets/30")), false);
  assert.equal(fake.calls.some((c) => c.pathname.endsWith("/assets/32")), false);

  const second = await runSync(fake, { maxAssetSize: 10 });
  assert.deepEqual(second.actions, []);
  assert.deepEqual(second.logs, ["synced 1 release, 0 actions"]);
});

test("404, null, empty object and object without id from tag lookup all count as missing", async () => {
  const releases = [
    makeRelease({ tag_name: "v1", created_at: "2026-01-01T00:00:00Z" }),
    makeRelease({ tag_name: "v2", created_at: "2026-01-02T00:00:00Z" }),
    makeRelease({ tag_name: "v3", created_at: "2026-01-03T00:00:00Z" }),
    makeRelease({ tag_name: "v4", created_at: "2026-01-04T00:00:00Z" }),
  ];
  const fake = createFakeFetch({
    githubPages: [releases],
    giteeTagResponses: {
      v1: () => new Response("not found", { status: 404 }),
      v2: () => new Response("null", { status: 200 }),
      v3: () => new Response("{}", { status: 200 }),
      v4: () => jsonResponse({ message: "Release does not exist" }, 200),
    },
  });

  const { actions } = await runSync(fake);

  assert.deepEqual(actions, ["created v1", "created v2", "created v3", "created v4"]);
});

test("a download whose SHA-256 differs from digest throws and nothing is uploaded", async () => {
  const expected = Buffer.from("expected-bytes");
  const corrupted = Buffer.from("corrupt!-bytes");
  const asset = makeAsset({ id: 50, name: "app.apk", bytes: expected });
  const release = makeRelease({ tag_name: "v4.0.0", assets: [asset] });
  const fake = createFakeFetch({ githubPages: [[release]], assetBytes: { 50: corrupted } });

  await assert.rejects(() => runSync(fake), /sha256 mismatch/);
  assert.equal(fake.calls.some((c) => c.method === "POST" && c.pathname.endsWith("/attach_files")), false);
});

test("a download whose byte length differs from size throws and nothing is uploaded", async () => {
  const asset = makeAsset({ id: 51, name: "app.apk", bytes: Buffer.from("123456"), digest: null });
  const release = makeRelease({ tag_name: "v4.1.0", assets: [asset] });
  const fake = createFakeFetch({ githubPages: [[release]], assetBytes: { 51: Buffer.from("123") } });

  await assert.rejects(() => runSync(fake), /size mismatch/);
  assert.equal(fake.calls.some((c) => c.method === "POST" && c.pathname.endsWith("/attach_files")), false);
});

test("drafts are skipped, releases are processed oldest first and GitHub pagination is followed", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) =>
    makeRelease({
      tag_name: `v0.${i}`,
      draft: i !== 0 && i !== 1,
      created_at: i === 0 ? "2026-03-01T00:00:00Z" : i === 1 ? "2026-01-01T00:00:00Z" : "2026-04-01T00:00:00Z",
    }),
  );
  const page2 = [
    makeRelease({ tag_name: "v-draft", draft: true, created_at: "2025-01-01T00:00:00Z" }),
    makeRelease({ tag_name: "v-mid", created_at: "2026-02-01T00:00:00Z" }),
  ];
  const fake = createFakeFetch({ githubPages: [page1, page2] });

  const { actions } = await runSync(fake);

  assert.deepEqual(actions, ["created v0.1", "created v-mid", "created v0.0"]);
  const listCalls = fake.calls.filter((c) => c.pathname === `/repos/${REPO}/releases`);
  assert.equal(listCalls.length, 2);
  assert.equal(listCalls[0].searchParams.page, "1");
  assert.equal(listCalls[0].searchParams.per_page, "100");
  assert.equal(listCalls[1].searchParams.page, "2");
});

test("an HTTP error message includes method, sanitized URL, status and snippet and contains neither token", async () => {
  const release = makeRelease({ tag_name: "v5.0.0" });
  const longNoise = "x".repeat(600);
  const giteeFake = createFakeFetch({
    githubPages: [[release]],
    overrides: [
      (entry) => {
        if (entry.pathname.includes("/releases/tags/v5.0.0")) {
          return new Response(`bad ${GITEE_TOKEN} and ${GH_TOKEN} ${longNoise}`, { status: 502 });
        }
      },
    ],
  });

  await assert.rejects(
    () => runSync(giteeFake),
    (err) => {
      assert.match(err.message, /^GET https:\/\/gitee\.com\/api\/v5\/repos\/laurentwu\/open-exercises-dataset\/releases\/tags\/v5\.0\.0 returned 502: /);
      assert.ok(!err.message.includes(GITEE_TOKEN));
      assert.ok(!err.message.includes(GH_TOKEN));
      assert.ok(!err.message.includes("access_token"));
      const snippet = err.message.split("returned 502: ")[1];
      assert.ok(snippet.length <= 500);
      return true;
    },
  );

  const ghFake = createFakeFetch({
    overrides: [
      (entry) => {
        if (entry.pathname === `/repos/${REPO}/releases`) {
          return new Response(`unauthorized ${GH_TOKEN}`, { status: 401 });
        }
      },
    ],
  });

  await assert.rejects(
    () => runSync(ghFake),
    (err) => {
      assert.match(err.message, /^GET https:\/\/api\.github\.com\/repos\/laurentwu\/open-exercises-dataset\/releases\?per_page=100&page=1 returned 401: /);
      assert.ok(!err.message.includes(GH_TOKEN));
      assert.ok(!err.message.includes(GITEE_TOKEN));
      return true;
    },
  );
});

test("Gitee releases not on GitHub are left alone and attach_files pagination is followed", async () => {
  const bytes = Buffer.from("ok");
  const keepAssets = Array.from({ length: 100 }, (_, i) => makeAsset({ id: 1000 + i, name: `file-${i}.bin`, bytes }));
  const release = makeRelease({ tag_name: "v6.0.0", name: "v6.0.0", body: "Many files", assets: keepAssets });
  const fake = createFakeFetch({
    githubPages: [[release]],
    giteeReleases: {
      "v6.0.0": {
        id: 600,
        tag_name: "v6.0.0",
        name: "v6.0.0",
        body: `Many files\n\n同步自 GitHub：https://github.com/${REPO}/releases/tag/v6.0.0`,
        prerelease: false,
      },
      "gitee-only-v0.1": {
        id: 601,
        tag_name: "gitee-only-v0.1",
        name: "Gitee Only",
        body: "Keep me",
        prerelease: false,
      },
    },
    giteeAttachFiles: {
      600: [
        ...keepAssets.map((a, i) => ({ id: 7000 + i, name: a.name, size: a.size })),
        { id: 8000, name: "extra-page-2.bin", size: 9 },
      ],
    },
  });

  const { actions } = await runSync(fake);

  assert.deepEqual(actions, ["deleted v6.0.0/extra-page-2.bin"]);
  assert.equal(
    fake.calls.filter((c) => c.method === "GET" && c.pathname === `/api/v5/repos/${REPO}/releases/600/attach_files`).length,
    2,
  );
  assert.equal(fake.calls.some((c) => c.pathname.includes("601") || c.pathname.includes("gitee-only-v0.1")), false);
});

test("the CLI exits 1 with a clear message when required environment variables are missing", () => {
  const baseEnv = {
    PATH: process.env.PATH,
    GITHUB_REPOSITORY: REPO,
    GITHUB_TOKEN: GH_TOKEN,
    GITEE_REPO: REPO,
    GITEE_TOKEN,
  };
  for (const missing of ["GITEE_TOKEN", "GITHUB_TOKEN", "GITHUB_REPOSITORY", "GITEE_REPO"]) {
    const env = { ...baseEnv };
    delete env[missing];
    const result = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(missing));
    assert.equal(result.stderr.trim().split("\n").length, 1);
  }
});
