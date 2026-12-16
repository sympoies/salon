# UI package

`mountApp` from `@agent-console/ui/app` takes two optional branding options.

## Set the application title

- `appName` sets the rendered application title and the document title.
- When omitted, the title is `Agent Console`.

```ts
import { mountApp } from "@agent-console/ui/app";

mountApp(document.getElementById("root"), { appName: "Example" });
```

## Set the application icon

- `appIcon` is `{ dark, light }`: two image URLs for the header mark.
- `dark` is used on dark surfaces. `light` is used on light and Paper surfaces.
- It replaces the mark everywhere it renders: the dashboard header, login,
  settings and the device sign-in page.
- When omitted, the Salon mark is shown.
  A host that relied on the former Agent Console mark must pass its own `appIcon`.

```ts
mountApp(root, { appName: "Example", appIcon: { dark: "/mark-dark.svg", light: "/mark-light.svg" } });
```
