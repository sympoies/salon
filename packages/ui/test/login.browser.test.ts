import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { launchPage } from "./support/browserPage.ts";

test("token sign-in remembers a browser only by choice and never falls back after rejection", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const bundle = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false, logLevel: "silent", resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "login-fixture",
      resolveId(id) { if (id.endsWith("login-fixture.tsx")) return "\0login-fixture.tsx"; },
      load(id) {
        if (id !== "\0login-fixture.tsx") return;
        return `import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { Login } from '/src/Login.tsx';
          window.signedIn = false;
          window.requests = [];
          window.fetch = async (url, init) => {
            window.requests.push(JSON.parse(init.body));
            return new Response('{}', { status: window.accept ? 200 : 401 });
          };
          createRoot(document.querySelector('#root')).render(<Login onSignedIn={() => window.signedIn = true} />);`;
      },
    }],
    build: { write: false, target: "esnext", lib: { entry: "login-fixture.tsx", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(item => item.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><meta name="viewport" content="width=device-width"><style>${css}</style>
      <div id="root"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const page = await launchPage();
  t.after(() => page.close());
  await page.setViewport(320, 640, 1);
  await page.navigate(`http://127.0.0.1:${address.port}`);
  const frame = () => page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await frame();
  const token = "sample-access-token";
  await page.evaluate(`
    window.field = document.querySelector('input[type=password]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, '${token}');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    window.choice = document.querySelector('input[type=checkbox]');
    window.submitLogin = () => document.querySelector('[data-testid=console-sign-in]').click();
  `);
  assert.equal(await page.evaluate("choice?.labels[0].textContent.trim()"), "Remember this browser for 30 days");
  assert.equal(await page.evaluate("choice.checked"), false);
  await page.evaluate("submitLogin()");
  await frame();
  assert.deepEqual(await page.evaluate("requests"), [{ token }]);
  assert.equal(await page.evaluate("document.querySelector('.err').textContent"), "Invalid token.");

  await page.evaluate("field.focus()");
  await page.pressTab();
  assert.equal(await page.evaluate("document.activeElement === choice"), true);
  await page.pressSpace();
  await page.evaluate("submitLogin()");
  await frame();
  assert.deepEqual(await page.evaluate("requests"), [{ token }, { token, rememberBrowser: true }]);
  assert.equal(await page.evaluate("signedIn"), false);
  assert.equal(await page.evaluate("field.value"), token);
  assert.equal(await page.evaluate("choice.checked"), true);
  assert.match(await page.evaluate<string>("document.querySelector('.err').textContent"),
    /browser was not remembered.*check.*token.*clear.*sign in again/i);
  assert.equal(await page.evaluate("document.documentElement.scrollWidth"), 320);

  await page.evaluate("window.accept = true; submitLogin()");
  await frame();
  assert.equal(await page.evaluate("signedIn"), true);
  assert.deepEqual(await page.evaluate("requests.at(-1)"), { token, rememberBrowser: true });
  const stored = await page.evaluate<string>("JSON.stringify(localStorage)");
  assert.equal(stored.includes(token), false);
  assert.equal(stored.includes("rememberBrowser"), false);
  assert.equal(await page.evaluate("document.cookie"), "");
});
