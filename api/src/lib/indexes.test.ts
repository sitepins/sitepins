import { GitProvider } from "@/modules/git-provider/git-provider.model";
import { Organization } from "@/modules/organization/organization.model";
import { Project } from "@/modules/project/project.model";
import { describe, expect, it } from "vitest";

describe("indexes behind hot queries", () => {
  it.each([
    [Organization, { org_id: 1 }],
    [Organization, { owner: 1, createdAt: 1 }],
    [Organization, { "members.user_id": 1 }],
    [Project, { org_id: 1 }],
    [Project, { user_id: 1 }],
    [GitProvider, { user_id: 1, provider: 1 }],
  ])("%o has %o", (model, keys) => {
    const indexes = model.schema.indexes().map(([fields]) => fields);
    expect(indexes).toContainEqual(keys);
  });
});
