// Publica los mods que sube el panel 24/7. Lo ejecuta GitHub Actions en el repositorio de contenido; no hace falta tocarlo.
// Junta los trozos de la rama temporal, comprueba cada archivo y los pone en una Release.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { GH_TOKEN, SUBIDA = "", GITHUB_REPOSITORY, GITHUB_API_URL = "https://api.github.com", UPLOADS_URL = "https://uploads.github.com" } = process.env;
if (!/^[0-9a-f-]{36}$/.test(SUBIDA)) throw new Error("Subida no válida");
const repo = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}`;
const [upload, failed] = [`subida/${SUBIDA}`, `fallo/${SUBIDA}`];
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function call(ok, method, url, body, extra = {}) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(url.startsWith("http") ? url : repo + url, {
      method, body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
      headers: { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "realsafio-content", ...extra },
    }).catch(() => null);
    if (r && ok.includes(r.status)) return r;
    const slow = r?.status === 429 || (r?.status === 403 && (r.headers.has("retry-after") || r.headers.get("x-ratelimit-remaining") === "0"));
    if (attempt >= 6 || (r && r.status < 500 && !slow)) throw new Error(`${method} ${new URL(r?.url ?? repo).pathname}: ${r?.status ?? "sin conexión"}`);
    await wait(slow ? Number(r.headers.get("retry-after") || 60) * 1000 : 1000 * 2 ** attempt);
  }
}
const json = async (...a) => (await call(...a)).json();
const read = async (sha) => Buffer.from(await (await call([200], "GET", `/git/blobs/${sha}`, undefined, { accept: "application/vnd.github.raw+json" })).arrayBuffer());
const assets = async (id) => {
  const out = [];
  for (let page = 1; ; page++) {
    const list = await json([200], "GET", `/releases/${id}/assets?per_page=100&page=${page}`);
    out.push(...list);
    if (list.length < 100) return out;
  }
};

const tip = (await json([200], "GET", `/git/ref/heads/${upload}`)).object.sha;
const work = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "mods-"));
const drafts = [];
try {
  const { tree } = await json([200], "GET", `/git/trees/${(await json([200], "GET", `/git/commits/${tip}`)).tree.sha}?recursive=1`);
  const parts = new Map(tree.map((t) => [t.path, t.sha]));
  const { tag, title, notes, manifest, pieces, perRelease, files } = JSON.parse((await read(parts.get("subida.json"))).toString("utf8"));

  const joined = path.join(work, "todo");
  for (let i = 0; i < pieces; i++) fs.appendFileSync(joined, await read(parts.get(`parte-${String(i).padStart(5, "0")}`)));
  const fd = fs.openSync(joined, "r");
  let offset = 0;
  const load = ({ sha256, size }) => {
    const data = Buffer.alloc(size);
    for (let n = 0; n < size;) { const got = fs.readSync(fd, data, n, size - n, offset + n); if (!got) throw new Error("Faltan datos"); n += got; }
    offset += size;
    if (createHash("sha256").update(data).digest("hex") !== sha256) throw new Error(`Un archivo llegó dañado: ${sha256}`);
    return data;
  };

  for (let n = 0; n * perRelease < files.length; n++) {
    const mine = files.slice(n * perRelease, (n + 1) * perRelease);
    const name = n ? `${tag}-parte${n + 1}` : tag;
    const old = await call([200, 404], "GET", `/releases/tags/${encodeURIComponent(name)}`);
    if (old.status === 200) {
      // La página se cerró después de publicar: si están todos los archivos, no hay nada que repetir.
      const there = new Map((await assets((await old.json()).id)).map((a) => [a.name, a]));
      const same = (f, a) => a && a.size === f.size && (!a.digest || a.digest === `sha256:${f.sha256}`);
      if (!mine.every((f) => same(f, there.get(f.name ?? f.sha256)))) throw new Error(`Ya existe otra publicación con el nombre ${name}. Publica con un número de versión nuevo.`);
      for (const f of mine) offset += f.size;
      continue;
    }
    const release = await json([201], "POST", "/releases", { tag_name: name, name: n ? `${title} (parte ${n + 1})` : title, body: notes, draft: true });
    drafts.push(release.id);
    const put = (asset, data) => call([201], "POST", `${UPLOADS_URL}/repos/${GITHUB_REPOSITORY}/releases/${release.id}/assets?name=${asset}`, data, { "content-type": "application/octet-stream" });
    for (const f of mine) { const data = load(f); await put(f.name ?? f.sha256, data); console.log(`Subido ${f.name ?? f.sha256} (${f.size} bytes)`); }
    if (!n) await put("manifest.json", Buffer.from(manifest));
  }
  // Se publican al final: nadie ve una Release incompleta.
  while (drafts.length) { await call([200], "PATCH", `/releases/${drafts[0]}`, { draft: false }); drafts.shift(); }
  await call([204], "DELETE", `/git/refs/heads/${upload}`);
  console.log(`Publicado: ${title}`);
} catch (e) {
  console.error(e);
  for (const id of drafts) await call([204, 404], "DELETE", `/releases/${id}`).catch(() => {});
  await call([201], "POST", "/git/refs", { ref: `refs/heads/${failed}`, sha: tip }).catch(() => {});
  await call([204], "DELETE", `/git/refs/heads/${upload}`).catch(() => {});
  process.exitCode = 1;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
