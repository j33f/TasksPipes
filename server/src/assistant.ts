/**
 * The AI assistant on a task (lot 2 of the assistant): it proposes a better title, description and field values,
 * from the task, its sub-tasks and its comments, following simple rules (general ones, then those of the pipe's
 * type and of the task's type, which the models can change). Nothing is saved here: the person sees the proposal
 * next to what is there and applies what they keep. Confidential tasks never reach the AI.
 */
import { aiConfig, complete, type AiMessage } from "./ai.js";
import { TASK_SELECT, isConfidential, taskVisibleSql, teamOnlyKinds } from "./access.js";
import { query, type Row } from "./db.js";
import { bad, forbidden } from "./errors.js";
import { cleanFieldValue } from "./fields.js";
import { pipeTypeById, taskTypeById, type Field } from "./pipeTypes.js";
import type { Locale } from "./i18n.js";
import { searchTasks } from "./search.js";

/** Field types the assistant may fill (people, files and documents stay with people). */
const FILLABLE = new Set(["text", "textarea", "number", "money", "date", "url", "email", "phone", "select", "multiselect", "checkbox"]);

export interface Proposal {
  /** Another type that fits the task better, among those its pipe offers. */
  taskType?: string;
  title?: string;
  description?: string;
  fields?: Record<string, unknown>;
  /** What the assistant did, or what it could not do, in a sentence or two. */
  notes?: string;
}

const RULES = `You help people keep their tasks clear and complete, in a task manager.
Improve the task given as JSON:
- title: short and clear (at most 120 characters); keep it when it is already good;
- description: complete and well organised Markdown, keeping every fact, link and decision already there (the
  description and the comments); never invent facts, names, dates or figures: when something is missing, say it in notes;
- fields: fill or improve the fields listed, only with what the task and its comments say; for a "select" field use one of
  its options exactly; for "multiselect" a list of them; dates as YYYY-MM-DD; numbers as numbers; leave out a field you cannot fill.
- taskType: when the task clearly is of another kind than its type, the id of a better one among "types" (else null);
  then leave fields out (they belong to the current type) and say why in notes.
Write in the language of the task (the one of its title and description).
Answer with one JSON object and nothing else:
{"taskType": string or null, "title": string or null, "description": string or null, "fields": {"<field id>": value}, "notes": string}
null (or leaving a field out) keeps what is there.`;

/** The task types a task may take in its pipe: plain task, and those of the pipe's type. */
export function typeChoices(pipeKind: string | null) {
  const ids = ["task", ...(pipeTypeById(pipeKind)?.taskTypes ?? [])];
  return ids.map((id) => taskTypeById(id)).filter((x): x is NonNullable<typeof x> => Boolean(x))
    .map((x) => ({ id: x.id, label: x.label, description: x.description }));
}

/** What the AI is told of a task. */
export async function taskFacts(t: Row, fields: Field[]) {
  const [comments, items] = await Promise.all([
    query(
      `SELECT e.comment, e.created_at, u.name FROM task_events e JOIN users u ON u.id = e.actor_id
       WHERE e.task_id = $1 AND e.type = 'comment' AND e.comment IS NOT NULL ORDER BY e.id DESC LIMIT 40`,
      [t.id]
    ),
    query(`SELECT text, done FROM task_items WHERE task_id = $1 ORDER BY position, created_at LIMIT 100`, [t.id]),
  ]);
  const values = (t.fields ?? {}) as Record<string, unknown>;
  const types = typeChoices(t.pipe_kind ?? null);
  return {
    ...(types.length > 1 ? { types } : {}),
    title: t.title,
    description: t.description ?? "",
    type: taskTypeById(t.task_type)?.label ?? t.task_type,
    pipe: t.pipe_name ?? null,
    fields: fields.map((f) => ({ id: f.id, label: f.label, type: f.type, ...(f.options ? { options: f.options } : {}), ...(f.hint ? { hint: f.hint } : {}), value: values[f.id] ?? null })),
    subtasks: items.rows.map((i) => `${i.done ? "[x]" : "[ ]"} ${i.text}`),
    // Oldest first, as they were written.
    comments: comments.rows.reverse().map((c) => ({ by: c.name, at: c.created_at, text: String(c.comment).slice(0, 4000) })),
  };
}

/** The first JSON object of an answer (models sometimes wrap it in a code block or a sentence). */
export function parseAnswer(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw bad("The AI's answer could not be read");
  try {
    const v = JSON.parse(text.slice(start, end + 1));
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch { /* below */ }
  throw bad("The AI's answer could not be read");
}

/** The parts of an answer that are valid and differ from the task; what is wrong is dropped. */
export function cleanProposal(answer: Record<string, unknown>, t: Row, fields: Field[]): Proposal {
  const out: Proposal = {};
  const type = textOf(answer.taskType, Infinity, false);
  if (type && type !== t.task_type && typeChoices(t.pipe_kind ?? null).some((x) => x.id === type)) out.taskType = type;
  const title = textOf(answer.title, 300);
  if (title && title !== t.title) out.title = title;
  const description = textOf(answer.description, 100_000);
  if (description && description !== (t.description ?? "").trim()) out.description = description;
  const values = changedFields(answer.fields, t, fields);
  // Fields belong to the current type: none with another one.
  if (Object.keys(values).length && !out.taskType) out.fields = values;
  const notes = textOf(answer.notes, 1000);
  if (notes) out.notes = notes;
  return out;
}

/** A string of an answer, trimmed (unless `trim` is false) and capped; "" for anything else. */
const textOf = (v: unknown, max: number, trim = true) => (typeof v === "string" ? (trim ? v.trim() : v).slice(0, max) : "");

/** Field values of an answer that the fields accept and that differ from the task's. */
function changedFields(answered: unknown, t: Row, fields: Field[]): Record<string, unknown> {
  const current = (t.fields ?? {}) as Record<string, unknown>;
  const given = answered && typeof answered === "object" && !Array.isArray(answered) ? (answered as Record<string, unknown>) : {};
  const values: Record<string, unknown> = {};
  for (const f of fields) {
    if (!(f.id in given) || given[f.id] === null || given[f.id] === "") continue;
    try {
      const v = cleanFieldValue(f, given[f.id]);
      if (v !== null && JSON.stringify(v) !== JSON.stringify(current[f.id] ?? null)) values[f.id] = v;
    } catch { /* a value the field refuses: left out */ }
  }
  return values;
}

/** What the person said to the assistant: answers to its questions, and a discussion. */
export interface Exchange {
  answers?: { question: string; answer: string }[];
  discussion?: AiMessage[];
}

/** Answers and discussion, checked and capped (they come from the browser). */
export function cleanExchange(input: unknown): Exchange {
  const b = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const answers = (Array.isArray(b.answers) ? b.answers : []).slice(0, 20)
    .map((a) => ({ question: str(a?.question, 500), answer: str(a?.answer, 4000) }))
    .filter((a) => a.question && a.answer);
  const discussion = (Array.isArray(b.discussion) ? b.discussion : []).slice(-30)
    .map((m) => ({ role: m?.role === "assistant" ? "assistant" : "user", content: str(m?.content, 4000) }) as AiMessage)
    .filter((m) => m.content);
  return { ...(answers.length ? { answers } : {}), ...(discussion.length ? { discussion } : {}) };
}

/** The AI, its rules for this task, the fields it may fill and what it is told of the task. */
async function context(t: Row) {
  const cfg = aiConfig();
  if (!cfg?.model) throw bad("No AI assistant is set up on this instance");
  if (isConfidential(t)) throw forbidden("The AI assistant never sees confidential tasks");
  const type = taskTypeById(t.task_type);
  const fields = (type?.fields ?? []).filter((f) => FILLABLE.has(f.type));
  const rules = [pipeTypeById(t.pipe_kind)?.assistant, type?.assistant].filter(Boolean);
  const kindRules = rules.length ? `\n\nRules of this kind of task:\n- ${rules.join("\n- ")}` : "";
  return { cfg, fields, kindRules, facts: await taskFacts(t, fields) };
}

/** A proposal for a task the person may edit, using what they answered or discussed, if anything. */
export async function assistTask(t: Row, exchange: Exchange = {}): Promise<Proposal> {
  const { cfg, fields, kindRules, facts } = await context(t);
  const told = exchange.answers || exchange.discussion
    ? `\n\nThe person also told you this (it is as reliable as the task itself):\n${JSON.stringify(exchange)}`
    : "";
  const text = await complete(cfg, RULES + kindRules, [{ role: "user", content: JSON.stringify(facts) + told }], { maxTokens: 8000 });
  return cleanProposal(parseAnswer(text), t, fields);
}

const REPHRASE = `You help a person write a task in a task manager. Rephrase the text they are writing (a task's
description) so that it is clear, well organised and easy to act on, as Markdown: short paragraphs, lists where they
help, headings only for long texts.
- Keep every fact, figure, date, name, link and decision; invent nothing, add nothing that is not said.
- Keep mentions written @[Name](mention:<id>) and links exactly as they are.
- Write in the language of the text.
Answer with the rephrased text only.`;

/** A clearer version of the text being written, for a task of that title and type (never for a confidential one). */
export async function rephrase(input: { text: string; title: string; type: string | null; pipe: string | null }): Promise<string> {
  const cfg = aiConfig();
  if (!cfg?.model) throw bad("No AI assistant is set up on this instance");
  const text = input.text.trim().slice(0, 20_000);
  if (text.length < REPHRASE_MIN) throw bad("Write a little more first");
  const facts = { title: input.title.trim().slice(0, 300), type: input.type, pipe: input.pipe, text };
  const answer = (await complete(cfg, REPHRASE, [{ role: "user", content: JSON.stringify(facts) }], { maxTokens: 8000 })).trim();
  if (!answer) throw bad("The AI gave no answer: it may have run out of tokens");
  return answer.slice(0, 100_000);
}

/** Below this, there is too little to rephrase. */
export const REPHRASE_MIN = 30;

const QUESTIONS = `You help people keep their tasks clear and complete, in a task manager.
Read the task given as JSON and find what is missing or unclear to do it (or to fill its empty fields).
Ask at most 6 short questions, most useful first; none about what the task or its comments already say.
For each, offer 2 to 5 likely answers when you can guess them (else none).
Write in the language of the task. Answer with one JSON object and nothing else:
{"questions": [{"question": string, "options": [string]}]}
No question when nothing is missing: {"questions": []}.`;

export interface Question {
  question: string;
  options: string[];
}

/** The questions of an answer, checked and capped. */
export function cleanQuestions(answer: Record<string, unknown>): Question[] {
  const list = Array.isArray(answer.questions) ? answer.questions : [];
  return list
    .map((q) => ({
      question: typeof q?.question === "string" ? q.question.trim().slice(0, 500) : "",
      options: (Array.isArray(q?.options) ? q.options : []).filter((o: unknown) => typeof o === "string" && o.trim())
        .map((o: string) => o.trim().slice(0, 200)).slice(0, 5),
    }))
    .filter((q) => q.question)
    .slice(0, 6);
}

/** What the assistant asks to complete the task or clear up what is vague. */
export async function assistQuestions(t: Row): Promise<Question[]> {
  const { cfg, kindRules, facts } = await context(t);
  const text = await complete(cfg, QUESTIONS + kindRules, [{ role: "user", content: JSON.stringify(facts) }], { maxTokens: 4000 });
  return cleanQuestions(parseAnswer(text));
}

const DISCUSSION = `You help a person clarify one of their tasks, in a task manager. The task is given as JSON below.
Discuss it with them: answer briefly, ask one thing at a time, suggest options. Never invent facts about the task.
Write in the language the person writes in. Plain text or short Markdown.`;

/** The assistant's next message in a discussion about the task. */
export async function assistDiscussion(t: Row, messages: AiMessage[]): Promise<string> {
  if (!messages.length || messages.at(-1)!.role !== "user") throw bad("Write a message first");
  const { cfg, kindRules, facts } = await context(t);
  const text = await complete(cfg, `${DISCUSSION}${kindRules}\n\nThe task:\n${JSON.stringify(facts)}`, messages, { maxTokens: 2000 });
  return text.trim().slice(0, 8000);
}

const SEARCH_QUERIES = `You help a person find tasks in a task manager whose search matches tasks containing every word given.
Turn their question into at most 4 short searches of 1 to 3 words each (words likely written in the tasks: names,
subjects; in the language of the question, singular), most likely first. Answer with one JSON object and nothing else:
{"queries": [string]}`;

const SEARCH_ANSWER = `You help a person find tasks in a task manager. Their question and the tasks found are given as JSON.
Answer the question in a few sentences using only these tasks, naming them by key (e.g. TP-12); say so when none fits.
Write in the language of the question. Answer with one JSON object and nothing else:
{"answer": string, "tasks": [the keys of the tasks that answer the question, most relevant first]}`;

/** The assistant's answer to a question about one's tasks, with the tasks it names (only tasks the person sees). */
export async function assistSearch(userId: string, lang: Locale, question: string) {
  const q = question.trim().slice(0, 500);
  if (!q) throw bad("Ask a question first");
  const cfg = aiConfig();
  if (!cfg?.model) throw bad("No AI assistant is set up on this instance");
  const queries = parseAnswer(await complete(cfg, SEARCH_QUERIES, [{ role: "user", content: q }], { maxTokens: 1000 })).queries;
  const words = [q, ...(Array.isArray(queries) ? queries : [])].filter((x): x is string => typeof x === "string" && Boolean(x.trim())).slice(0, 5);
  const found = new Map<string, Awaited<ReturnType<typeof searchTasks>>[number]>();
  for (const w of words) {
    for (const r of await searchTasks(userId, lang, w.slice(0, 200))) {
      // Confidential tasks never reach the AI.
      if (!r.confidential && found.size < 40) found.set(r.id, r);
    }
  }
  const tasks = [...found.values()];
  if (!tasks.length) return { answer: null, tasks: [] };
  const plain = (s: string | null) => (s ?? "").replace(/[\u0002\u0003]/g, "");
  const facts = tasks.map((r) => ({ key: r.key, title: r.title, status: r.status, where: [r.space.name, r.pipe?.name, r.column].filter(Boolean).join(" › "), owner: r.owner?.name ?? null, excerpt: plain(r.snippet) }));
  const answer = parseAnswer(await complete(cfg, SEARCH_ANSWER, [{ role: "user", content: JSON.stringify({ question: q, tasks: facts }) }], { maxTokens: 2000 }));
  const keys = (Array.isArray(answer.tasks) ? answer.tasks : []).map(String);
  const named = keys.map((k) => tasks.find((r) => r.key === k)).filter((r): r is (typeof tasks)[number] => Boolean(r));
  return {
    answer: typeof answer.answer === "string" ? answer.answer.trim().slice(0, 4000) : null,
    tasks: [...new Set(named)],
  };
}

const FILTER = `You help a person filter the tasks they are looking at, in a task manager. Their request and the tasks are given
as JSON (each task has a number "n"). Keep the tasks that match the request by meaning, not only by words: synonyms,
other languages, the subject, the kind of work, who owns it, how urgent or late it is, its labels or its state.
Answer with one JSON object and nothing else: {"tasks": [the "n" of the tasks that match]} ({"tasks": []} when none does).`;

/** At most this many tasks are sent to the AI by a smart filter. */
export const FILTER_MAX = 300;

/**
 * A smart filter: among the tasks the person is looking at (their ids), those the AI finds match the request, in the
 * order given. Only tasks the person sees are read; confidential ones never reach the AI (counted in `skipped`).
 */
export async function assistFilter(userId: string, request: unknown, ids: unknown) {
  const q = typeof request === "string" ? request.trim().slice(0, 500) : "";
  if (!q) throw bad("Write what you are looking for first");
  const cfg = aiConfig();
  if (!cfg?.model) throw bad("No AI assistant is set up on this instance");
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).filter((x): x is string => typeof x === "string" && UUID_RE.test(x)))].slice(0, FILTER_MAX);
  if (!wanted.length) return { ids: [], skipped: 0 };
  const { rows } = await query(
    `${TASK_SELECT} WHERE t.id = ANY($1::uuid[]) AND ${taskVisibleSql("$2", "$3")}`,
    [wanted, userId, teamOnlyKinds()]
  );
  const open = rows.filter((t) => !isConfidential(t));
  const skipped = rows.length - open.length;
  if (!open.length) return { ids: [], skipped };
  const order = new Map(wanted.map((id, i) => [id, i]));
  open.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  const facts = open.map((t, i) => ({
    n: i + 1,
    title: t.title,
    type: taskTypeById(t.task_type)?.label ?? t.task_type,
    state: t.status,
    pipe: t.pipe_name ?? null,
    owner: t.assignee_name ?? null,
    ...(t.priority ? { priority: ["", "urgent", "high", "normal", "low"][t.priority] } : {}),
    ...(t.due_date ? { due: t.due_date } : {}),
    ...(Array.isArray(t.labels) && t.labels.length ? { labels: t.labels.map((l: { name: string }) => l.name) } : {}),
    ...(t.description ? { description: String(t.description).slice(0, 400) } : {}),
  }));
  const answer = parseAnswer(await complete(cfg, FILTER, [{ role: "user", content: JSON.stringify({ request: q, tasks: facts }) }], { maxTokens: 4000 }));
  const picked = new Set((Array.isArray(answer.tasks) ? answer.tasks : []).map(Number));
  return { ids: open.filter((_, i) => picked.has(i + 1)).map((t) => t.id as string), skipped };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
