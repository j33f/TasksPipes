import type {
  IDataObject, IHookFunctions, ILoadOptionsFunctions, INodeType, INodeTypeDescription, IWebhookFunctions, IWebhookResponseData,
} from "n8n-workflow";
import { NodeConnectionTypes } from "n8n-workflow";
import { EVENTS, apiBase, signedBy } from "../shared";
import { pipeOptions } from "../TasksPipes/TasksPipes.node";

/**
 * Starts a workflow on a pipe's events. Activating the workflow makes a webhook on the pipe (POST /pipes/{id}/webhooks,
 * a write token of a member of its space); deactivating it deletes it. Each delivery's signature is checked with the
 * secret TasksPipes gave, and refused when wrong.
 */
export class TasksPipesTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: "TasksPipes Trigger",
    name: "tasksPipesTrigger",
    icon: "file:taskspipes.svg",
    group: ["trigger"],
    version: 1,
    subtitle: '={{$parameter["events"].join(", ")}}',
    description: "Starts the workflow when tasks of a TasksPipes pipe are created, moved, assigned, commented or done",
    defaults: { name: "TasksPipes Trigger" },
    inputs: [],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: "tasksPipesApi", required: true }],
    webhooks: [{ name: "default", httpMethod: "POST", responseMode: "onReceived", path: "webhook" }],
    properties: [
      {
        displayName: "Pipe Name or ID", name: "pipeId", type: "options", typeOptions: { loadOptionsMethod: "getPipes" }, default: "", required: true,
        description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
      },
      {
        displayName: "Events", name: "events", type: "multiOptions", default: ["task.created"], required: true,
        options: EVENTS.map((e) => ({ name: e, value: e })),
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

  webhookMethods = {
    default: {
      async checkExists(this: IHookFunctions): Promise<boolean> {
        return Boolean(this.getWorkflowStaticData("node").webhookId);
      },
      async create(this: IHookFunctions): Promise<boolean> {
        const creds = await this.getCredentials("tasksPipesApi");
        const hook = (await this.helpers.httpRequestWithAuthentication.call(this, "tasksPipesApi", {
          method: "POST",
          url: `${apiBase(creds.url)}/pipes/${this.getNodeParameter("pipeId") as string}/webhooks`,
          json: true,
          body: { url: this.getNodeWebhookUrl("default"), events: this.getNodeParameter("events") as string[] },
        })) as { id: string; secret: string };
        const data = this.getWorkflowStaticData("node");
        data.webhookId = hook.id;
        data.secret = hook.secret;
        return true;
      },
      async delete(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData("node");
        if (data.webhookId) {
          const creds = await this.getCredentials("tasksPipesApi");
          await this.helpers.httpRequestWithAuthentication.call(this, "tasksPipesApi", {
            method: "DELETE", url: `${apiBase(creds.url)}/webhooks/${data.webhookId as string}`, json: true,
          }).catch(() => undefined); // Already deleted in the app.
        }
        delete data.webhookId;
        delete data.secret;
        return true;
      },
    },
  };

  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const req = this.getRequestObject() as unknown as { rawBody?: Buffer; body: IDataObject; headers: Record<string, string | undefined> };
    const secret = String(this.getWorkflowStaticData("node").secret ?? "");
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body));
    if (!signedBy(secret, req.headers["x-taskspipes-timestamp"], raw, req.headers["x-taskspipes-signature"])) {
      this.getResponseObject().status(401).json({ error: "Invalid signature" });
      return { noWebhookResponse: true };
    }
    // A test delivery (the Ping button) starts nothing.
    if (req.body.event === "ping") return { webhookResponse: { ok: true } };
    return { workflowData: [this.helpers.returnJsonArray(req.body)] };
  }
}
