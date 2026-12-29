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
  await expect(page.getByLabel("Keep", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Turn encryption on/ }).click();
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
