import type { IAuthenticateGeneric, ICredentialTestRequest, ICredentialType, INodeProperties } from "n8n-workflow";

/** A TasksPipes instance and a personal access token (Settings › Access tokens), sent as a bearer token. */
export class TasksPipesApi implements ICredentialType {
  name = "tasksPipesApi";
  displayName = "TasksPipes API";
  icon = "file:taskspipes.svg" as const;
  documentationUrl = "https://doc.taskspipes.com";
  properties: INodeProperties[] = [
    {
      displayName: "Address of TasksPipes",
      name: "url",
      type: "string",
      default: "",
      placeholder: "https://tasks.example.com",
      required: true,
    },
    {
      displayName: "Access Token",
      name: "token",
      type: "string",
      typeOptions: { password: true },
      default: "",
      required: true,
      description: "A personal access token (tp_…) made in TasksPipes, Settings › Access tokens. Read and write, to change tasks.",
    },
  ];

  authenticate: IAuthenticateGeneric = {
    type: "generic",
    properties: { headers: { Authorization: "=Bearer {{$credentials.token}}" } },
  };

  test: ICredentialTestRequest = {
    request: { baseURL: '={{$credentials.url.replace(/\\/+$/, "")}}', url: "/api/v1/me" },
  };
}
