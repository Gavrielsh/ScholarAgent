import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MemoryCrisisStore } from "@/lib/domain/agent/crisisEscalation";
import { ingestDocumentTool, manageUserTool } from "@/lib/domain/agent/organizationalTools";
import { buildProductionRegistry, type ProductionPorts } from "@/lib/domain/agent/productionRegistry";
import { createOrganizationalRegistry } from "@/lib/domain/agent/organizationalTools";
import type { ToolContext } from "@/lib/domain/agent/toolRegistry";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const SECRET_PHONE = "035550199";
const SECRET_TEXT = "OMEGA-7741 secret query";

function caller(level: 0 | 1 | 2 | 3): ToolContext {
  return { userId: USER_ID, permissionLevel: level, requestId: "req-1" };
}

function ports(overrides: Partial<ProductionPorts> = {}): ProductionPorts {
  return {
    retrieve: async () => 2,
    loadTurns: async () => [
      { userId: USER_ID, permissionLevel: 2, occurredAt: 1_700_000_000_000, content: SECRET_TEXT },
    ],
    historyCount: async () => 4,
    listUsers: async () => [{ phone: SECRET_PHONE, displayName: "יעל", permissionLevel: 2 }],
    addUser: async () => true,
    deleteUser: async () => "deleted",
    acceptUpload: async () => undefined,
    alertCrisis: async () => undefined,
    ...overrides,
  };
}

describe("production organizational registry", () => {
  it("advertises action-level approval without marking every call as required", () => {
    expect(manageUserTool.requiresApproval).toBe(false);
    expect(ingestDocumentTool.requiresApproval).toBe(false);
    expect(manageUserTool.approvalScope).toBe("action");
    expect(ingestDocumentTool.approvalScope).toBe("action");
    const listed = createOrganizationalRegistry().listToolsForRole(0);
    expect(listed.find((tool) => tool.name === "manage_user")?.approvalScope).toBe("action");
    expect(listed.find((tool) => tool.name === "search_knowledge")?.approvalScope).toBeUndefined();
  });

  it("counts only RLS-scoped retrieval and drops message text from the report", async () => {
    const source = readFileSync(join(process.cwd(), "lib/domain/agent/productionRegistry.ts"), "utf8");
    expect(source).not.toContain("Bypass");
    expect(source).not.toContain("querySimilarDocumentsBypassRls");
    let seenLevel = -1;
    const registry = buildProductionRegistry({
      ports: ports({
        retrieve: async (_query, level) => {
          seenLevel = level;
          return 3;
        },
      }),
      reportNow: () => 1_700_000_100_000,
    });
    const search = await registry.invoke("search_knowledge", { query: "hello" }, caller(2));
    expect(search).toEqual({ ok: true, data: { matchCount: 3 } });
    expect(seenLevel).toBe(2);
    const summary = await registry.invoke("get_staff_summary", { date: "today" }, caller(0));
    expect(summary.ok).toBe(true);
    expect(JSON.stringify(summary)).not.toContain(SECRET_TEXT);
    const history = await registry.invoke("get_user_history", { displayName: "יעל" }, caller(0));
    expect(history).toEqual({ ok: true, data: { matchCount: 4 } });
    expect(JSON.stringify(history)).not.toContain(SECRET_PHONE);
  });

  it("keeps a crisis handoff when the responder alert throws", async () => {
    const registry = createOrganizationalRegistry({
      crisis: new MemoryCrisisStore({ now: () => 1_700_000_000_000 }),
      onCrisisOpen() {
        throw new Error(`notify exploded ${SECRET_TEXT} ${SECRET_PHONE}`);
      },
    });
    const opened = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    expect(opened).toMatchObject({ ok: true, data: { handedOff: true, fault: "notifier_fault" } });
    expect(JSON.stringify(opened)).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(opened)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(opened)).not.toContain("notify exploded");
  });
});
