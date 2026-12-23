import { describe, expect, it } from "vitest";
import { readDocs } from "./docs.js";

describe("the search in the documentation", () => {
  it("puts the section about the topic first, not the longest one", () => {
    const first = (topic: string) => readDocs(topic)[0]?.title;
    expect(first("recurring tasks every month")).toBe("Tasks");
    expect(first("migrate tasks from Jira")).toBe("Export and import");
    expect(first("webhooks when a task changes")).toBe("Public API and webhooks");
    expect(readDocs("zzqqxx")).toEqual([]);
  });
});
