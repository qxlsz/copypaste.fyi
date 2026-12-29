import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page, baseURL }) => {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== baseURL) return route.abort();
    if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
    return route.continue();
  });
  await page.goto("/");
});

test("the header opens the command menu and links to self-host instructions", async ({
  page,
}) => {
  await expect(
    page.getByRole("link", { name: "copypaste.fyi home" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open command menu" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("link", { name: "self-host" })
    .click();
  await expect(
    page.getByRole("button", { name: "Create new paste" }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/about$/);
  await expect(
    page.getByRole("heading", { name: /same binary as this site/i }),
  ).toBeVisible();
});

test("the composer exposes retention and inline encryption controls", async ({
  page,
}) => {
  await expect(page.getByLabel("Expires in", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Encrypt" }).click();
  await expect(
    page.getByLabel("Encryption key", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Get link", exact: true }),
  ).toBeVisible();
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test.describe(`composer at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("Agents keeps the draft and cannot submit it with an editor shortcut", async ({
      page,
    }) => {
      let submissions = 0;
      await page.route("**/api/pastes", (route) => {
        submissions++;
        return route.fulfill({ json: {} });
      });
      const editor =
        viewport.width === 390
          ? page.getByPlaceholder(/Type here/)
          : page.locator(".monaco-editor .view-lines").first();
      await editor.click();
      await page.keyboard.type("draft");
      const agents = page
        .getByRole("navigation", { name: "Workspace" })
        .getByRole("link", { name: "Agents" });
      await expect(agents).toHaveAttribute("href", "/#agents");
      await agents.click();
      await expect(agents).toHaveAttribute("aria-current", "page");
      await page.keyboard.press("Control+Enter");
      await page.goBack();
      if (viewport.width === 390) await expect(editor).toHaveValue("draft");
      else await expect(editor).toHaveText("draft");
      expect(submissions).toBe(0);
    });

    test("prepares a private one-time handoff and reads only on request", async ({
      page,
      baseURL,
    }) => {
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      const agents = page.getByRole("link", { name: "Agents", exact: true });
      const id = "handoff";
      const shareableUrl = baseURL + "/p/" + id;
      let writes = 0;
      let reads = 0;
      let key = "";
      let valid = true;
      let external = false;
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.protocol.startsWith("http") && url.origin !== baseURL)
          external = true;
        if (
          key &&
          (url.href.includes(key) ||
            (url.pathname !== "/api/pastes/" + id &&
              request.headers()["x-paste-key"]))
        )
          valid = false;
      });
      await page.route("**/api/pastes", (route) => {
        writes++;
        const payload = route.request().postDataJSON();
        key = payload.encryption?.key;
        valid &&=
          !!key &&
          payload.content === "draft" &&
          payload.format === "markdown" &&
          payload.retention_minutes === 10 &&
          payload.burn_after_reading === true;
        return route.fulfill({ json: { id, shareableUrl } });
      });
      await page.route("**/api/pastes/" + id, (route) => {
        reads++;
        valid &&= route.request().headers()["x-paste-key"] === key;
        return reads === 1
          ? route.fulfill({ json: { id, content: "Synthetic one-time text" } })
          : route.fulfill({ status: 410 });
      });
      await page.evaluate(() => {
        let clipboard = "";
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async (text: string) => {
              clipboard = text;
            },
            readText: async () => clipboard,
          },
        });
      });
      const editor =
        viewport.width === 390
          ? page.getByPlaceholder(/Type here/)
          : page.locator(".monaco-editor .view-lines").first();
      await editor.click();
      await page.keyboard.type("draft");
      await page.getByLabel("Format", { exact: true }).selectOption("markdown");
      if (viewport.width === 390)
        await page.getByRole("button", { name: /Options/ }).click();
      await page.getByLabel("Expires in", { exact: true }).selectOption("10");
      await page.getByRole("switch", { name: "Burn after reading" }).click();
      await agents.click();
      await expect(page).toHaveURL(baseURL + "/#agents");
      await page.goBack();
      await expect(editor).toBeVisible();
      await page.goForward();
      await button("Prepare agent paste").click();
      await expect(button("AI agent")).toHaveAttribute("aria-pressed", "true");
      expect(writes).toBe(0);
      await button("Get link").click();
      await expect(button("Copy agent receipt")).toBeVisible();
      expect(writes).toBe(1);
      expect(valid).toBe(true);
      expect(
        await page.evaluate(
          async () => !(await navigator.clipboard.readText()),
        ),
      ).toBe(true);
      await button("Copy agent receipt").click();
      await expect(
        page.getByText("Receipt copied", { exact: true }),
      ).toBeVisible();
      const privateState = () =>
        page.evaluate(async () => {
          const { key } = JSON.parse(await navigator.clipboard.readText());
          return (
            !!key &&
            ![
              document.body.innerHTML,
              location.href,
              JSON.stringify(history.state),
              JSON.stringify(sessionStorage),
              JSON.stringify(localStorage),
            ].some((value) => value.includes(key))
          );
        });
      expect(await privateState()).toBe(true);
      await agents.click();
      const field = page.getByLabel("Private receipt JSON");
      const paste = () =>
        field.evaluate(async (node) => {
          const data = new DataTransfer();
          data.setData("text/plain", await navigator.clipboard.readText());
          node.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData: data,
              bubbles: true,
              cancelable: true,
            }),
          );
        });
      await paste();
      await expect(page.getByText(/Key ••••/)).toBeVisible();
      await expect(field).toHaveValue("");
      expect(await privateState()).toBe(true);
      expect(reads).toBe(0);
      await button("Read paste").click();
      await expect(page.getByText("Synthetic one-time text")).toBeVisible();
      await expect(button("Read paste")).toBeDisabled();
      expect(reads).toBe(1);
      await button("Clear").click();
      await expect(page.getByText("Synthetic one-time text")).toHaveCount(0);
      await paste();
      await button("Read paste").click();
      await expect(
        page.getByRole("region", { name: "Read a receipt" }).getByRole("alert"),
      ).toContainText("already consumed");
      expect(reads).toBe(2);
      expect(await privateState()).toBe(true);
      expect(valid).toBe(true);
      expect(external).toBe(false);
    });

    test("immediate Paste replaces typed text and Get link submits it", async ({
      page,
    }) => {
      const sample = "clipboard sample";
      await page.evaluate((text) => {
        Object.defineProperty(navigator, "clipboard", {
          value: {
            readText: async () => text,
            writeText: async (value: string) => {
              document.body.dataset.copied = value;
            },
          },
        });
        Object.defineProperty(navigator, "share", {
          value: async (data: ShareData) => {
            document.body.dataset.shared = data.url;
          },
        });
      }, sample);
      const submit = page.getByRole("button", {
        name: "Get link",
        exact: true,
      });
      await expect(submit).toBeInViewport({ ratio: 1 });
      const mobile = viewport.width === 390;
      const editor = mobile
        ? page.getByPlaceholder(/Type here/)
        : page.locator(".monaco-editor .view-lines").first();
      await editor.click();
      await page.keyboard.type("typed");
      await page.getByRole("button", { name: "Paste", exact: true }).click();
      if (mobile) await expect(editor).toHaveValue(sample);
      else await expect(editor).toHaveText(sample);

      const url = new URL("/p/demo", page.url()).href;
      await page.route("**/api/pastes", (route) =>
        route.fulfill({ json: { id: "demo", shareableUrl: url } }),
      );
      const request = page.waitForRequest("**/api/pastes");
      await submit.click();
      expect((await request).postDataJSON().content).toBe(sample);
      await page
        .getByRole("button", { name: "Copy link", exact: true })
        .click();
      await expect(page.locator("body")).toHaveAttribute("data-copied", url);
      await page
        .getByRole("button", { name: "Share link", exact: true })
        .click();
      await expect(page.locator("body")).toHaveAttribute("data-shared", url);
      await page.getByRole("button", { name: "Show QR code" }).click();
      await expect(
        page.getByAltText("QR code for the paste share link"),
      ).toBeVisible();
    });
  });
}

test("phone keyboard leaves Get link and active privacy settings visible", async ({
  page,
}) => {
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/");
    const editor = page.getByPlaceholder(/Type here/);
    await editor.fill("private draft");
    const options = page.getByRole("button", { name: /Options/ });
    const summary = options.locator(".summary");
    await expect(summary).toHaveText("1 day · Unencrypted");
    await options.click();
    await page.getByLabel("Expires in", { exact: true }).selectOption("10");
    const burn = page.getByRole("switch", { name: "Burn after reading" });
    await burn.click();
    await expect(
      page.getByText(/The page asks before opening. API and raw reads use the link/),
    ).toBeVisible();
    await expect(summary).toHaveText("10 minutes · Burn · Unencrypted");
    const action = page.getByRole("button", { name: "Get link", exact: true });
    const checkRow = async () => {
      const status = await summary.boundingBox();
      const submit = await action.boundingBox();
      expect(status!.x + status!.width).toBeLessThanOrEqual(submit!.x);
      expect(status!.y + status!.height).toBeLessThanOrEqual(
        submit!.y + submit!.height,
      );
      expect(status!.y).toBeGreaterThanOrEqual(submit!.y);
      expect(
        await summary.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    };
    await checkRow();
    await burn.click();
    await page.getByRole("button", { name: "Encrypt", exact: true }).click();
    await expect(summary).toHaveText("10 minutes · Encrypted");
    await burn.click();
    await editor.focus();
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, "height", { value: 370 });
      window.visualViewport?.dispatchEvent(new Event("resize"));
    });
    await expect(summary).toHaveText("10 minutes · Burn · Encrypted");
    await checkRow();
    for (const control of [options, action]) {
      const bounds = await control.evaluate((el) =>
        el.getBoundingClientRect().toJSON(),
      );
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(width);
      expect(bounds.top).toBeGreaterThanOrEqual(0);
      expect(bounds.bottom).toBeLessThanOrEqual(370);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
    }
  }
});
