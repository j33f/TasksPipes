/** Pipes. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { one, query } from "./db.js";
import { bad } from "./errors.js";
import { DEFAULT_PIPE_TYPE, allPipeTypes, allTaskTypes } from "./pipeTypes.js";
import { localeOf, localizePipeType, localizeTaskType } from "./i18n.js";
import { type Req } from "./routes-shared.js";

export async function pipeRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Pipes --------------------------------------------------------------

  // In the language of the page; select options keep their stored values (see localizeTaskType).
  // Types I turned off are flagged `disabled`; so is a task type offered only by pipe types I turned off.
  app.get("/catalog", async function getCatalog(req) {
    const lang = localeOf(req);
    const off = new Set<string>((await one(`SELECT disabled_pipe_types FROM users WHERE id = $1`, [me(req)]))?.disabled_pipe_types ?? []);
    const pipeTypes = allPipeTypes();
    const offeredBy = (id: string) => pipeTypes.filter((p) => p.taskTypes.includes(id));
    return {
      pipeTypes: pipeTypes.map((p) => ({ ...localizePipeType(lang, p), disabled: off.has(p.id) })),
      taskTypes: allTaskTypes().map((t) => {
        const by = offeredBy(t.id);
        return { ...localizeTaskType(lang, t), disabled: by.length > 0 && by.every((p) => off.has(p.id)) };
      }),
    };
  });

  // Turns pipe types off or on for me (the general type, behind personal pipes, always stays on).
  app.put("/me/disabled-pipe-types", async function putMeDisabledPipeTypes(req: Req) {
    const ids = req.body?.pipeTypes;
    if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) throw bad("Invalid pipe type");
    const known = new Set(allPipeTypes().map((p) => p.id));
    const list = [...new Set(ids as string[])].filter((id) => known.has(id) && id !== DEFAULT_PIPE_TYPE);
    await query(`UPDATE users SET disabled_pipe_types = $2 WHERE id = $1`, [me(req), list]);
    return { pipeTypes: list };
  });
}
