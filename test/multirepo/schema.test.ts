import assert from "node:assert/strict";
import test from "node:test";
import { parse } from "yaml";
import { servicePathOf, parseExistingServiceEntries, recipeOf, StackRecipeSchema, WorkspaceConfigSchema } from "../../src/multirepo/schema.ts";

const recipe = { start: "npm start", ports: [3000], width: 1, rss_bytes: 536870912 };

test("S10 legacy string entries and object entries both parse and resolve", () => {
  const legacy = WorkspaceConfigSchema.parse(parse('services: ["services/api", "services/web"]\ndocs_home: docs/\n'));
  assert.deepEqual(legacy.services.map(servicePathOf), ["services/api", "services/web"]);
  assert.deepEqual(legacy.services.map(recipeOf), [undefined, undefined]);
  const objects = WorkspaceConfigSchema.parse(parse('services:\n  - path: services/api\n    recipe:\n      start: npm start\n      ports: [3000]\n      width: 1\n      rss_bytes: 536870912\ndocs_home: docs/\n'));
  assert.deepEqual(objects.services.map(servicePathOf), ["services/api"]);
  assert.deepEqual(recipeOf(objects.services[0]), recipe);
  assert.deepEqual(StackRecipeSchema.parse(recipe), recipe);
});

test("S9 existing entries reject malformed paths but preserve valid paths with invalid recipes", () => {
  assert.equal(parseExistingServiceEntries(["services/api", 5]), undefined);
  assert.equal(parseExistingServiceEntries([{ path: "wrong/api", recipe }]), undefined);
  for (const invalid of [
    { ...recipe, width: 0 }, { ...recipe, start: "" }, { ...recipe, start: "   " },
  ]) {
    assert.deepEqual(parseExistingServiceEntries([{ path: "services/api", recipe: invalid }]), { paths: ["services/api"], confirmedRecipes: {} });
  }
  assert.deepEqual(parseExistingServiceEntries(["services/web", { path: "services/api", recipe }]), { paths: ["services/web", "services/api"], confirmedRecipes: { "services/api": recipe } });
});

test("S9 first duplicate service entry wins even when it has no valid recipe", () => {
  assert.deepEqual(parseExistingServiceEntries(["services/api", { path: "services/api", recipe }]), {
    paths: ["services/api", "services/api"], confirmedRecipes: {},
  });
  assert.deepEqual(parseExistingServiceEntries([
    { path: "services/api", recipe: { ...recipe, width: 0 } },
    { path: "services/api", recipe },
  ]), { paths: ["services/api", "services/api"], confirmedRecipes: {} });
});
