import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { makeSession } from "./support/fixtures.ts";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import { fixedDisplayDefaults } from "./support/displayDefaults.ts";

const ssr = createUiSsrHarness();
after(async () => ssr.close());

test("a long model display label shortens in the badge at desktop and phone widths", async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const { UiExtensionsProvider, createUiExtensionRegistry } = await ssr.loadModule<typeof import("../src/extensions.tsx")>("/src/extensions.tsx");
  const { SessionModelBadge } = await ssr.loadModule<{ SessionModelBadge: ComponentType<{ session: { model?: string | null } }> }>("/src/SessionModelBadge.tsx");
  const label = "A long display name for the example model";
  const registry = createUiExtensionRegistry([{ id: "models", displayDefaults: fixedDisplayDefaults({
    models: { "example-model": { label } },
  }) }]);
  const markup = renderToStaticMarkup(createElement(UiExtensionsProvider, { registry },
    createElement(SessionModelBadge, { session: makeSession({ model: "example-model" }) })));
  for (const width of [1200, 360]) {
    const measurement = measureUiMarkup<{ text: string; clientWidth: number; scrollWidth: number }>(
      `<div style="width:160px;overflow:hidden">${markup}</div>`, width,
      `const name = document.querySelector('.session-model-name');
       const result = { text: name.textContent, clientWidth: name.clientWidth, scrollWidth: name.scrollWidth };`,
    );
    assert.equal(measurement.text, label, `${width}px badge shows the label, not the id`);
    assert.ok(measurement.scrollWidth > measurement.clientWidth, `${width}px label is shortened by the badge's ellipsis: ${JSON.stringify(measurement)}`);
  }
});
