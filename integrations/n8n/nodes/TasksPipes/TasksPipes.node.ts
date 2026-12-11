import type {
  IDataObject, IExecuteFunctions, IHttpRequestMethods, ILoadOptionsFunctions, INodeExecutionData, INodePropertyOptions, INodeType,
  INodeTypeDescription,
} from "n8n-workflow";
import { NodeConnectionTypes, NodeOperationError } from "n8n-workflow";
import { apiBase, taskFields } from "../shared";

type Caller = IExecuteFunctions | ILoadOptionsFunctions;

/** A call to the TasksPipes API with the node's credentials. */
export async function call(fn: Caller, method: IHttpRequestMethods, path: string, body?: IDataObject, qs?: IDataObject) {
  const creds = await fn.getCredentials("tasksPipesApi");
  return fn.helpers.httpRequestWithAuthentication.call(fn, "tasksPipesApi", {
    method, url: `${apiBase(creds.url)}${path}`, json: true, ...(body ? { body } : {}), ...(qs ? { qs } : {}),
  });
}

/** Every pipe of every space one can reach, still in use: "Space › Pipe". */
export async function pipeOptions(fn: Caller): Promise<INodePropertyOptions[]> {
  const spaces = (await call(fn, "GET", "/spaces")) as IDataObject[];
  const out: INodePropertyOptions[] = [];
  for (const s of spaces) {
    const space = (await call(fn, "GET", `/spaces/${s.id}`)) as { name: string; pipes?: { id: string; name: string; archived?: boolean }[] };
    for (const p of space.pipes ?? []) if (!p.archived) out.push({ name: `${space.name} › ${p.name}`, value: p.id });
  }
  return out;
}

const taskFieldOptions = [
  { displayName: "Description", name: "description", type: "string" as const, typeOptions: { rows: 4 }, default: "" },
  { displayName: "Column", name: "stage", type: "string" as const, default: "", description: "A column ID of the pipe (see Get Pipe); the first one by default" },
  { displayName: "Start Date", name: "startDate", type: "dateTime" as const, default: "" },
  { displayName: "Due Date", name: "dueDate", type: "dateTime" as const, default: "" },
  {
    displayName: "Priority", name: "priority", type: "options" as const, default: 3,
    options: [{ name: "Urgent", value: 1 }, { name: "High", value: 2 }, { name: "Medium", value: 3 }, { name: "Low", value: 4 }],
  },
  { displayName: "Points", name: "points", type: "number" as const, default: 0, description: "0 1 2 3 5 8 13 21 40 100" },
  { displayName: "Estimate (Minutes)", name: "estimateMinutes", type: "number" as const, default: 60 },
  { displayName: "Owner ID", name: "assigneeId", type: "string" as const, default: "", description: "A member of the team space (see Get Space)" },
  { displayName: "Task Type", name: "taskType", type: "string" as const, default: "", description: "One the pipe offers (see Get Pipe)" },
];

export class TasksPipes implements INodeType {
  description: INodeTypeDescription = {
    displayName: "TasksPipes",
    name: "tasksPipes",
    icon: "file:taskspipes.svg",
    group: ["transform"],
    version: 1,
    subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
    description: "Create, change, move and comment tasks in TasksPipes",
    defaults: { name: "TasksPipes" },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: "tasksPipesApi", required: true }],
    properties: [
      {
        displayName: "Resource", name: "resource", type: "options", noDataExpression: true, default: "task",
        options: [{ name: "Task", value: "task" }, { name: "Pipe", value: "pipe" }, { name: "Space", value: "space" }],
      },
      {
        displayName: "Operation", name: "operation", type: "options", noDataExpression: true, default: "create",
        displayOptions: { show: { resource: ["task"] } },
        options: [
          { name: "Comment", value: "comment", action: "Comment on a task" },
          { name: "Create", value: "create", action: "Create a task" },
          { name: "Get", value: "get", action: "Get a task" },
          { name: "Get My Tasks", value: "mine", action: "Get my tasks to do" },
          { name: "Move", value: "move", action: "Move a task to another pipe" },
          { name: "Search", value: "search", action: "Search tasks" },
          { name: "Update", value: "update", action: "Update a task" },
        ],
      },
      {
        displayName: "Operation", name: "operation", type: "options", noDataExpression: true, default: "get",
        displayOptions: { show: { resource: ["pipe"] } },
        options: [{ name: "Get", value: "get", action: "Get a pipe with its columns and tasks" }],
      },
      {
        displayName: "Operation", name: "operation", type: "options", noDataExpression: true, default: "getAll",
        displayOptions: { show: { resource: ["space"] } },
        options: [
          { name: "Get", value: "get", action: "Get a space with its pipes and members" },
          { name: "Get Many", value: "getAll", action: "Get the spaces one can reach" },
          { name: "Get Overview", value: "portfolio", action: "Get the overview of a space" },
        ],
      },
      {
        displayName: "Pipe Name or ID", name: "pipeId", type: "options", typeOptions: { loadOptionsMethod: "getPipes" }, default: "", required: true,
        description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
        displayOptions: { show: { resource: ["task"], operation: ["create", "move"] } },
      },
      {
        displayName: "Pipe Name or ID", name: "pipeId", type: "options", typeOptions: { loadOptionsMethod: "getPipes" }, default: "", required: true,
        description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
        displayOptions: { show: { resource: ["pipe"] } },
      },
      {
        displayName: "Space ID", name: "spaceId", type: "string", default: "", required: true,
        displayOptions: { show: { resource: ["space"], operation: ["get", "portfolio"] } },
      },
      {
        displayName: "Task ID", name: "taskId", type: "string", default: "", required: true,
        description: "The task's ID (task.id in a TasksPipes Trigger's output)",
        displayOptions: { show: { resource: ["task"], operation: ["get", "update", "move", "comment"] } },
      },
      {
        displayName: "Title", name: "title", type: "string", default: "", required: true,
        displayOptions: { show: { resource: ["task"], operation: ["create"] } },
      },
      {
        displayName: "Additional Fields", name: "additionalFields", type: "collection", placeholder: "Add Field", default: {},
        displayOptions: { show: { resource: ["task"], operation: ["create"] } },
        options: taskFieldOptions,
      },
      {
        displayName: "Update Fields", name: "updateFields", type: "collection", placeholder: "Add Field", default: {},
        displayOptions: { show: { resource: ["task"], operation: ["update"] } },
        options: [{ displayName: "Title", name: "title", type: "string", default: "" }, ...taskFieldOptions],
      },
      {
        displayName: "Column", name: "stage", type: "string", default: "",
        description: "A column ID of the target pipe; its first column when empty",
        displayOptions: { show: { resource: ["task"], operation: ["move"] } },
      },
      {
        displayName: "Comment", name: "body", type: "string", typeOptions: { rows: 4 }, default: "", required: true,
        displayOptions: { show: { resource: ["task"], operation: ["comment"] } },
      },
      {
        displayName: "Search", name: "query", type: "string", default: "", required: true,
        description: "Words, field values, or a task number (TP-123)",
        displayOptions: { show: { resource: ["task"], operation: ["search"] } },
      },
      {
        displayName: "Status", name: "status", type: "options", default: "",
        options: [
          { name: "Any", value: "" }, { name: "Open", value: "open" }, { name: "Done", value: "done" },
        ],
        displayOptions: { show: { resource: ["task"], operation: ["search"] } },
      },
    ],
  };

  methods = {
    loadOptions: {
      async getPipes(this: ILoadOptionsFunctions) {
        return pipeOptions(this);
      },
    },
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const out: INodeExecutionData[] = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const result = await run(this, i);
        const list = Array.isArray(result) ? result : [result];
        out.push(...list.map((json) => ({ json: json as IDataObject, pairedItem: { item: i } })));
      } catch (error) {
        if (this.continueOnFail()) {
          out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
          continue;
        }
        throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
      }
    }
    return [out];
  }
}

/** What one item asks for. */
async function run(fn: IExecuteFunctions, i: number): Promise<unknown> {
  const resource = fn.getNodeParameter("resource", i) as string;
  const operation = fn.getNodeParameter("operation", i) as string;
  const param = (name: string) => fn.getNodeParameter(name, i) as string;
  if (resource === "space") {
    if (operation === "getAll") return call(fn, "GET", "/spaces");
    if (operation === "portfolio") return call(fn, "GET", `/spaces/${param("spaceId")}/portfolio`);
    return call(fn, "GET", `/spaces/${param("spaceId")}`);
  }
  if (resource === "pipe") return call(fn, "GET", `/pipes/${param("pipeId")}`);
  switch (operation) {
    case "create": {
      const extra = taskFields(fn.getNodeParameter("additionalFields", i) as IDataObject);
      const { id } = (await call(fn, "POST", "/tasks", { title: param("title"), pipeId: param("pipeId"), ...extra })) as { id: string };
      return call(fn, "GET", `/tasks/${id}`);
    }
    case "update":
      await call(fn, "PATCH", `/tasks/${param("taskId")}`, taskFields(fn.getNodeParameter("updateFields", i) as IDataObject));
      return call(fn, "GET", `/tasks/${param("taskId")}`);
    case "move":
      await call(fn, "POST", `/tasks/${param("taskId")}/move`, taskFields({ pipeId: param("pipeId"), stage: param("stage") }));
      return call(fn, "GET", `/tasks/${param("taskId")}`);
    case "comment":
      return call(fn, "POST", `/tasks/${param("taskId")}/comments`, { body: param("body") });
    case "search":
      return call(fn, "GET", "/search", undefined, taskFields({ q: param("query"), status: param("status") }));
    case "mine":
      return call(fn, "GET", "/me/tasks");
    default:
      return call(fn, "GET", `/tasks/${param("taskId")}`);
  }
}
