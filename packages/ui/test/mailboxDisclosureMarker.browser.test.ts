import { strict as assert } from "node:assert";
import { test } from "node:test";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";

interface Marker { readonly shape: string; readonly open: boolean }
interface Measurement { readonly collapsed: Marker; readonly expanded: Marker; readonly toggled: Marker; readonly keyboard: Marker; readonly otherNotice: string }

const row = (open: boolean, id: string) => `<div class="session-notice mailbox-event"><details id="${id}" class="mailbox-event-disclosure"${open ? " open" : ""}>
  <summary><span class="session-notice-label">Mailbox</span><span class="mailbox-event-from">sender · host</span><span class="mailbox-event-state">Read</span></summary>
  <div class="mailbox-event-body">Body</div></details></div>`;
const markup = `${row(false, "closed")}${row(true, "start-open")}<div class="session-notice"><h3 class="session-notice-title">Notice</h3></div>`;
// The triangle is a masked pseudo-element; each state masks a different shape.
const script = `
  const marker = id => { const d = document.getElementById(id); return { shape: getComputedStyle(d.querySelector('summary'), '::before').maskImage, open: d.open }; };
  const result = { collapsed: marker('closed'), expanded: marker('start-open') };
  document.querySelector('#closed summary').click(); result.toggled = marker('closed');
  document.querySelector('#closed summary').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  document.querySelector('#closed summary').click(); result.keyboard = marker('closed');
  result.otherNotice = getComputedStyle(document.querySelector('.session-notice-title'), '::before').content;
`;

for (const theme of ["dark", "paper"]) for (const width of [384, 1500]) {
  test(`${theme} at ${width}px: the Mailbox row marker changes direction with the open state`, { skip: !hasHeadlessChrome() }, () => {
    const m = measureUiMarkup<Measurement>(markup, width, `document.documentElement.dataset.theme='${theme}';${script}`);
    // The collapsed mask is a right-pointing triangle (apex on the right edge); the expanded one points down (apex on the bottom edge).
    assert.match(decodeURIComponent(m.collapsed.shape), /viewBox='0 0 9 12'.*d='M0 0 9 6 0 12Z'/, "the collapsed row points right");
    assert.match(decodeURIComponent(m.expanded.shape), /viewBox='0 0 12 9'.*d='M0 0H12L6 9Z'/, "the expanded row points down");
    assert.deepEqual(m.collapsed, { shape: m.collapsed.shape, open: false });
    assert.deepEqual(m.expanded, { shape: m.expanded.shape, open: true }, "a row that starts expanded shows the down marker");
    assert.deepEqual(m.toggled, m.expanded, "the marker follows activation");
    assert.deepEqual(m.keyboard, m.collapsed);
    assert.match(m.otherNotice, /^(none|normal)$/, "other system rows gain no marker");
  });
}
