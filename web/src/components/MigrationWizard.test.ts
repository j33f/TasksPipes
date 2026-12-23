import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import MigrationWizard from "./MigrationWizard.svelte";
import type { Migration, MigrationTool } from "../lib/types";

const tools: MigrationTool[] = [
  { id: "trello", label: "Trello", file: { extensions: [".json"], help: "Export the board as JSON." }, api: { help: "Get a key.", credentials: [{ id: "key", label: "API key", secret: false }, { id: "token", label: "Token", secret: true }] } },
  { id: "spreadsheet", label: "CSV / Excel", file: { extensions: [".csv", ".xlsx"], help: "A CSV file." }, api: null },
];

const migration = (over: Partial<Migration> = {}): Migration => ({
  id: "m1", spaceId: "s1", tool: "trello", toolLabel: "Trello", via: "file", fileName: "board.json", status: "ready", projects: [],
  total: 2, done: 0, created: 0, skipped: 0, failed: 0, report: [], error: null, createdAt: new Date().toISOString(), finishedAt: null,
  plan: {
    total: 2,
    projects: [{
      id: "p1", name: "Website", include: true, tasks: 2, comments: 1, attachments: 0, pipe: "new", pipeName: "Website", kind: "mirror", columnsFrom: "", columnsFromChoices: [],
      columnChoices: [{ id: "c1", label: "To Do" }, { id: "c2", label: "Done" }], columns: [{ status: "To Do", column: "c1", count: 1 }, { status: "Done", column: "c2", count: 1 }],
      taskType: "task", taskTypes: [], fieldChoices: [], fields: [{ id: "cf1", name: "Size", type: "select", target: "new", count: 1 }],
      types: [], sprints: 0, inSprints: false, attachmentsField: null, mirror: true,
    }],
    people: [{ id: "x1", name: "Bob Durand", email: null, tasks: 1, match: "u-bob" }],
  },
  members: [{ id: "u-bob", name: "Bob Durand", email: "bob@example.com" }],
  pipes: [{ id: "pipe1", name: "Existing", kind: "general" }],
  personal: false,
  kinds: [{ id: "general", label: "Classic" }],
  ...over,
});

let calls: { method: string; url: string; body: Record<string, any> }[];
let current: Migration;
beforeEach(() => {
  calls = [];
  current = migration();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const method = init?.method ?? "GET";
    calls.push({ method, url, body });
    let json: unknown = {};
    if (url === "/api/migrations/tools") json = tools;
    else if (url === "/api/spaces/s1/migrations" && method === "GET") json = [];
    else if (url === "/api/spaces/s1/migrations") json = current;
    else if (url.endsWith("/plan")) {
      // The server answers with the plan the choices give.
      const kind = body.choices.projects[0].kind;
      current = migration({ plan: { ...current.plan!, projects: [{ ...current.plan!.projects[0], kind, mirror: kind === "mirror" }] } });
      json = current;
    } else if (url.endsWith("/start")) {
      current = migration({ status: "done", done: 2, created: 2 });
      json = { ok: true };
    } else if (url === "/api/migrations/m1") json = current;
    return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("migration from another tool", () => {
  it("reads an export file, shows where everything goes, then imports it", async () => {
    render(MigrationWizard, { spaceId: "s1", onclose: () => {} });
    await userEvent.click(await screen.findByRole("button", { name: /Trello/ }));
    expect(screen.getByText("Export the board as JSON.")).toBeTruthy();
    const input = document.querySelector("input[type=file]") as HTMLInputElement;
    await userEvent.upload(input, new File(['{"cards":[]}'], "board.json", { type: "application/json" }));
    expect(await screen.findByText("Website")).toBeTruthy();
    const create = calls.find((c) => c.url === "/api/spaces/s1/migrations" && c.method === "POST")!;
    expect(create.body).toEqual({ tool: "trello", file: { name: "board.json", content: btoa('{"cards":[]}') } });
    // The copied model shows the tool's columns; people are matched.
    expect(screen.getAllByText("To Do", { selector: "td" })).toHaveLength(2);
    expect((screen.getByLabelText("Bob Durand") as HTMLSelectElement).value).toBe("u-bob");

    await userEvent.selectOptions(screen.getByLabelText("Model"), "general");
    await vi.waitFor(() => expect(calls.at(-1)!.url).toBe("/api/migrations/m1/plan"));
    expect(calls.at(-1)!.body.choices.projects[0]).toMatchObject({ id: "p1", kind: "general", columns: {}, fields: {} });
    expect(calls.at(-1)!.body.choices.people).toEqual({ x1: "u-bob" });

    await userEvent.click(screen.getByRole("button", { name: "Import 2 tasks" }));
    expect(calls.some((c) => c.url === "/api/migrations/m1/start")).toBe(true);
    expect(await screen.findByText("2 tasks imported")).toBeTruthy();
  });

  it("connects to the tool's API with credentials that are only sent", async () => {
    current = migration({ via: "api", status: "choosing", plan: null, projects: [{ id: "b1", name: "Roadmap" }] });
    render(MigrationWizard, { spaceId: "s1", onclose: () => {} });
    await userEvent.click(await screen.findByRole("button", { name: /Trello/ }));
    await userEvent.click(screen.getByRole("button", { name: "Connection" }));
    expect(screen.getByText("The token is used for this migration only: it is never saved.")).toBeTruthy();
    expect((screen.getByLabelText("Token") as HTMLInputElement).type).toBe("password");
    await userEvent.type(screen.getByLabelText("API key"), "key123");
    await userEvent.type(screen.getByLabelText("Token"), "tok456");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByLabelText("Roadmap")).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ tool: "trello", credentials: { key: "key123", token: "tok456" } });
    await userEvent.click(screen.getByRole("button", { name: "Read these projects" }));
    expect(calls.find((c) => c.url.endsWith("/load"))!.body).toEqual({ projects: ["b1"], credentials: { key: "key123", token: "tok456" } });
  });

  it("signs in with the tool in another window, which hands its token to this page", async () => {
    const channels: { name: string; onmessage?: (e: { data: object }) => void; close: () => void }[] = [];
    vi.stubGlobal("BroadcastChannel", class {
      onmessage?: (e: { data: object }) => void;
      close = vi.fn();
      constructor(public name: string) {
        channels.push(this);
      }
    });
    const opened = vi.spyOn(window, "open").mockReturnValueOnce(null).mockReturnValue(window);
    tools.push({ id: "planner", label: "Planner", file: null, api: { help: "Sign in.", signIn: { path: "/auth/microsoft", label: "Sign in with Microsoft" }, credentials: [{ id: "token", label: "Access token", secret: true }] } });
    current = migration({ tool: "planner", via: "api", status: "choosing", plan: null, projects: [{ id: "b1", name: "Roadmap" }] });
    render(MigrationWizard, { spaceId: "s1", onclose: () => {} });
    await userEvent.click(await screen.findByRole("button", { name: /Planner/ }));
    expect(screen.queryByLabelText("Access token")).toBeNull();
    const button = screen.getByRole("button", { name: "Sign in with Microsoft" });
    await userEvent.click(button);
    expect(await screen.findByText(/Your browser blocked the sign-in window/)).toBeTruthy();
    await userEvent.click(button);
    channels.at(-1)!.onmessage!({ data: { error: "Refused" } });
    expect(await screen.findByText("Refused")).toBeTruthy();
    await userEvent.click(button);
    const url = String(opened.mock.lastCall![0]);
    expect(url).toMatch(/^\/auth\/microsoft\?channel=[0-9a-f]{32}$/);
    expect(channels.at(-1)!.name).toBe(`microsoft-${url.split("=")[1]}`);
    channels.at(-1)!.onmessage!({ data: { token: "tok" } });
    expect(await screen.findByLabelText("Roadmap")).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ tool: "planner", credentials: { token: "tok" } });
    expect(channels.at(-1)!.close).toHaveBeenCalled();
    tools.pop();
    opened.mockRestore();
  });

  it("asks for what the tool needs, marks what is optional, and maps the tool's types", async () => {
    tools.push({ id: "jira", label: "Jira", file: null, api: { help: "A token.", credentials: [{ id: "site", label: "Site", secret: false }, { id: "jql", label: "JQL", secret: false, optional: true }] } });
    const p = migration().plan!.projects[0];
    current = migration({ tool: "jira", toolLabel: "Jira", plan: { total: 2, people: [], projects: [{
      ...p, kind: "sprint", mirror: false, taskTypes: [{ id: "task", label: "Task" }, { id: "bug", label: "Bug report" }], types: [{ type: "Defect", taskType: "bug", count: 2 }], sprints: 3, inSprints: true,
    }] } });
    render(MigrationWizard, { spaceId: "s1", onclose: () => {} });
    await userEvent.click(await screen.findByRole("button", { name: /Jira/ }));
    expect(screen.getByText("(optional)")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Site"), "acme.atlassian.net");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(((await screen.findByLabelText("Defect")) as HTMLSelectElement).value).toBe("bug");
    expect(screen.getByText(/3 sprints/)).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("Defect"), "task");
    await vi.waitFor(() => expect(calls.at(-1)!.body.choices?.projects[0].types).toEqual({ Defect: "task" }));
    tools.pop();
  });

  it("lets one choose what the columns come from", async () => {
    current = migration();
    Object.assign(current.plan!.projects[0], { columnsFromChoices: [{ id: "", label: "Status" }, { id: "g", label: "Group" }] });
    render(MigrationWizard, { spaceId: "s1", onclose: () => {} });
    await userEvent.click(await screen.findByRole("button", { name: /Trello/ }));
    await userEvent.upload(document.querySelector("input[type=file]") as HTMLInputElement, new File(["{}"], "board.json", { type: "application/json" }));
    await userEvent.selectOptions(await screen.findByLabelText("Columns come from"), "g");
    await vi.waitFor(() => expect(calls.at(-1)!.url).toBe("/api/migrations/m1/plan"));
    expect(calls.at(-1)!.body.choices.projects[0]).toMatchObject({ id: "p1", columnsFrom: "g", columns: {}, fields: {} });
  });
});
