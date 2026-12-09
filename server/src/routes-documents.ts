/** Outline documents, and documents linked to a pipe. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { one, query, tx } from "./db.js";
import { type OutlineDocument } from "./outline.js";
import { linkSource } from "./links.js";
import { bad, forbidden, notFound } from "./errors.js";
import { localeOf, tr } from "./i18n.js";
import { getTaskRow } from "./access.js";
import { type Req, uuid, text, loadTaskFor, loadPipeFor, snapshot, recordEvent, MAX_PIPE_LINKS, presentLink, presentDoc } from "./routes-shared.js";

export async function documentRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Outline documents --------------------------------------------------

  app.get("/outline/documents", async function getOutlineDocuments(req: Req) {
    const q = String(req.query.q || "").trim();
    if (!q) {
      const { data } = await req.outline<OutlineDocument[]>("documents.list", { limit: 15, sort: "updatedAt", direction: "DESC" });
      return data.map((d) => presentDoc(d, req.outlineUrl));
    }
    // A pasted Outline document URL is resolved directly.
    const m = q.match(/\/doc\/([^/?#]+)/);
    if (m) {
      const { data } = await req.outline<OutlineDocument>("documents.info", { id: m[1] });
      return [presentDoc(data, req.outlineUrl)];
    }
    const { data } = await req.outline<{ document: OutlineDocument }[]>("documents.search", { query: q, limit: 15 });
    return data.map((r) => presentDoc(r.document, req.outlineUrl));
  });

  app.get("/outline/collections", async function getOutlineCollections(req) {
    const { data } = await req.outline<{ id: string; name: string }[]>("collections.list", { limit: 100 });
    return data.map((c) => ({ id: c.id, name: c.name }));
  });

  // ----- Documents linked to a pipe -------------------------------------------

  async function pipeForLinks(req: Req) {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    if (!role) throw forbidden();
    return p;
  }

  async function addLink(pipeId: string, userId: string, link: { url: string; title: string; outlineDocId?: string | null }) {
    const n = await one(`SELECT count(*)::int AS n FROM pipe_links WHERE pipe_id = $1`, [pipeId]);
    if (n!.n >= MAX_PIPE_LINKS) throw bad("A pipe holds at most {max} links.", { max: MAX_PIPE_LINKS });
    const row = await one(
      `INSERT INTO pipe_links (pipe_id, source, url, title, outline_doc_id, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [pipeId, linkSource(link.url), link.url, link.title, link.outlineDocId ?? null, userId]
    );
    return presentLink(row!);
  }

  // A page anywhere (http or https), or an Outline document picked in the search (its id kept).
  app.post("/pipes/:id/links", async function postPipesLinks(req: Req) {
    const p = await pipeForLinks(req);
    const b = req.body || {};
    const url = text(b.url, "Address", { required: true, max: 2000 });
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      /* checked below */
    }
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)) throw bad("Invalid address: it must start with https:// or http://");
    const title = text(b.title, "Title", { max: 500 }) || `${parsed.hostname}${parsed.pathname === "/" ? "" : parsed.pathname}`.slice(0, 500);
    return addLink(p.id, me(req), { url: parsed.href, title, outlineDocId: b.outlineDocId ? text(b.outlineDocId, "Document", { max: 200 }) : null });
  });

  app.delete("/pipes/:id/links/:linkId", async function deletePipesLinks(req: Req) {
    const p = await pipeForLinks(req);
    const gone = await one(`DELETE FROM pipe_links WHERE id = $1 AND pipe_id = $2 RETURNING id`, [uuid((req.params as { linkId: string }).linkId, "Link"), p.id]);
    if (!gone) throw notFound("Link not found");
    return { ok: true };
  });

  // An Outline document created from the pipe: titled like it, its description and a link back.
  app.post("/pipes/:id/outline-document", async function postPipesOutlineDocument(req: Req) {
    const p = await pipeForLinks(req);
    const collectionId = text(req.body?.collectionId, "Collection", { required: true, max: 100 });
    const { data } = await req.outline<OutlineDocument>("documents.create", {
      title: p.name,
      text: `${p.description || ""}\n\n---\n[${tr(localeOf(req), "TasksPipes pipe {name}", { name: p.name })}](${config.appUrl}/pipes/${p.id})`,
      collectionId,
      publish: true,
    });
    const doc = presentDoc(data, req.outlineUrl);
    return addLink(p.id, me(req), { url: doc.url ?? `${req.outlineUrl}/doc/${doc.id}`, title: doc.title, outlineDocId: doc.id });
  });

  app.post("/tasks/:id/outline-document", async function postTasksOutlineDocument(req: Req) {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "manage");
    const collectionId = text(req.body?.collectionId, "Collection", { required: true, max: 100 });
    const { data } = await req.outline<OutlineDocument>("documents.create", {
      title: t.title,
      text: `${t.description || ""}\n\n---\n[${tr(localeOf(req), "TasksPipes task #{n}", { n: t.number })}](${config.appUrl}/?task=${t.id})`,
      collectionId,
      publish: true,
    });
    const doc = presentDoc(data, req.outlineUrl);
    await tx(async (client) => {
      const row = await one(
        `UPDATE tasks SET outline_doc_id = $2, outline_doc_title = $3, outline_doc_url = $4, updated_at = now()
         WHERE id = $1 RETURNING id`,
        [t.id, doc.id, doc.title, doc.url],
        client
      ).then(() => getTaskRow(t.id, client));
      await recordEvent(client, t.id, uid, "updated", snapshot(t), snapshot(row!), null);
    });
    return doc;
  });
}
