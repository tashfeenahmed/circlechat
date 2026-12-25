// SPDX-License-Identifier: AGPL-3.0-only
// Skills library routes. Everyone signed in may read; builders and above may change.
import type { Context } from "hono";
import type { App } from "./app.ts";
import { READY_SKILLS, readySkill } from "./readySkills.ts";
import { MAX_UPLOAD_BYTES, PreviewStore, previewGithub, previewUpload } from "./skillsImport.ts";
import { SkillError, exportSkill, isScript, type Actor, type Skill } from "./skills.ts";
import { contentDisposition } from "./files.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** The list leaves out the long texts. */
function summary(s: Skill) {
  const { body: _b, files, ...rest } = s;
  return { ...rest, fileCount: files.length, hasScripts: files.some(isScript) };
}
const full = (s: Skill) => ({ ...summary(s), body: s.body, files: s.files, scripts: s.files.filter(isScript).map((f) => f.path) });

export function skillRoutes(api: any, app: App, requireBuilder: (c: Context) => { id: string }, fail: (status: number, message: string) => Error): void {
  const skills = app.skills;
  const previews = new PreviewStore();
  const as = (u: { id: string }): Actor => ({ type: "user", id: u.id });
  const route = (fn: (c: any) => Promise<Response> | Response) => async (c: any) => {
    try {
      return await fn(c);
    } catch (e) {
      throw e instanceof SkillError ? fail(e.status, e.message) : e;
    }
  };
  const one = (c: any): Skill => {
    const s = skills.get(c.req.param("id"));
    if (!s) throw fail(404, "This skill does not exist any more.");
    return s;
  };
  /** The request body, refused while it arrives when it is too large (the size header can lie). */
  const bytes = async (c: any, max: number): Promise<Buffer> => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (Number(c.req.header("content-length") ?? 0) > max) throw fail(413, "This is too large.");
    for await (const chunk of (c.req.raw.body ?? []) as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > max) throw fail(413, "This is too large.");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  const body = async (c: any): Promise<any> => {
    try {
      const b = JSON.parse((await bytes(c, MAX_BODY_BYTES)).toString("utf8"));
      if (b && typeof b === "object" && !Array.isArray(b)) return b;
    } catch (e) {
      if ((e as any).status) throw e;
    }
    throw fail(400, "invalid JSON");
  };

  api.get("/api/skills", (c: any) => c.json({ skills: skills.list(String(c.req.query("q") ?? "")).map(summary) }));
  api.post(
    "/api/skills",
    route(async (c) => {
      const u = requireBuilder(c);
      const b = await body(c);
      const s = skills.create({ name: b.name, title: b.title, description: b.description, body: b.body, files: b.files, access: b.access, agentIds: b.agentIds }, as(u));
      return c.json({ skill: full(s) });
    }),
  );

  // ready-made
  const readyKey = (name: string) => `ready:${name}`;
  api.get("/api/skills/ready", (c: any) => {
    const have = new Map(skills.list().filter((s) => s.source === "ready").map((s) => [s.sourceUrl, s.id]));
    return c.json({ ready: READY_SKILLS.map(({ files: _f, ...r }) => ({ ...r, first: !!r.first, skillId: have.get(readyKey(r.name)) ?? null })) });
  });
  api.get("/api/skills/ready/:name", (c: any) => {
    const r = READY_SKILLS.find((x) => x.name === c.req.param("name"));
    if (!r) throw fail(404, "This ready-made skill does not exist.");
    const s = readySkill(r);
    return c.json({ skill: { ...s, files: s.files.map((f) => ({ path: f.path })) } });
  });
  api.post(
    "/api/skills/ready",
    route(async (c) => {
      const u = requireBuilder(c);
      const { names } = await body(c);
      const picks = Array.isArray(names) ? READY_SKILLS.filter((r) => names.includes(r.name)) : [];
      if (!picks.length) throw fail(400, "Choose a ready-made skill.");
      const have = new Set(skills.list().filter((s) => s.source === "ready").map((s) => s.sourceUrl));
      const added = picks
        .filter((r) => !have.has(readyKey(r.name)))
        .map((r) => skills.create({ ...readySkill(r), name: skills.freeName(r.name), source: "ready", sourceUrl: readyKey(r.name), note: "Ready-made" }, as(u)));
      return c.json({ skills: added.map(summary) });
    }),
  );

  // from outside
  api.post(
    "/api/skills/import/preview",
    route(async (c) => {
      const u = requireBuilder(c);
      const isJson = /^application\/json/i.test(c.req.header("content-type") ?? "");
      const found = isJson
        ? await previewGithub(String((await body(c)).url ?? ""), app.cfg.skillsFetch ?? fetch)
        : previewUpload(await bytes(c, MAX_UPLOAD_BYTES), String(c.req.query("filename") ?? "SKILL.md").slice(0, 200));
      return c.json({ preview: previews.put(u.id, found) });
    }),
  );
  api.post(
    "/api/skills/import",
    route(async (c) => {
      const u = requireBuilder(c);
      const b = await body(c);
      return c.json({ skills: previews.add(String(b.previewId ?? ""), u.id, b.picks, skills).map(summary) });
    }),
  );

  api.get("/api/skills/:id", (c: any) => c.json({ skill: full(one(c)) }));
  api.patch(
    "/api/skills/:id",
    route(async (c) => {
      const u = requireBuilder(c);
      const s = one(c);
      const b = await body(c);
      const note = typeof b.note === "string" ? b.note : undefined;
      const s2 = skills.update(
        s.id,
        { name: b.name, title: b.title, description: b.description, body: b.body, files: b.files, enabled: b.enabled, access: b.access, agentIds: b.agentIds, baseVersion: b.baseVersion, note },
        as(u),
      );
      return c.json({ skill: full(s2) });
    }),
  );
  api.delete(
    "/api/skills/:id",
    route((c) => {
      requireBuilder(c);
      skills.delete(one(c).id);
      return c.json({ ok: true });
    }),
  );
  api.get("/api/skills/:id/versions", (c: any) =>
    c.json({ versions: skills.versions(one(c).id).map((v) => ({ n: v.n, title: v.title, author: v.author, note: v.note, ts: v.ts })) }),
  );
  api.get("/api/skills/:id/versions/:n", (c: any) => {
    const v = skills.versions(one(c).id).find((x) => x.n === Number(c.req.param("n")));
    if (!v) throw fail(404, "That version is gone.");
    return c.json({ version: v });
  });
  api.post(
    "/api/skills/:id/restore",
    route(async (c) => {
      const u = requireBuilder(c);
      const s = one(c);
      return c.json({ skill: full(skills.restore(s.id, Number((await body(c)).n), as(u))) });
    }),
  );
  api.get("/api/skills/:id/export", (c: any) => {
    const f = exportSkill(one(c));
    return new Response(new Uint8Array(f.data), {
      headers: { "content-type": f.mime, "content-disposition": contentDisposition("attachment", f.filename), "x-content-type-options": "nosniff", "cache-control": "no-store" },
    });
  });
}
