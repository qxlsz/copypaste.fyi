import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "../theme/ThemeProvider";
import { PasteFormPage } from "./PasteForm";

function compose() {
  const posts: string[] = [];
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width"),
  }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url !== "/api/pastes") return Response.json({});
    posts.push(JSON.parse(String(init.body)).content);
    return Response.json({ id: "sample", shareableUrl: "/p/sample" });
  });
  render(
    <BrowserRouter>
      <QueryClientProvider client={new QueryClient()}>
        <ThemeProvider>
          <PasteFormPage />
        </ThemeProvider>
      </QueryClientProvider>
    </BrowserRouter>,
  );
  return { posts, editor: screen.getByPlaceholderText(/Type here/) };
}

const button = (name: string) => screen.getByRole("button", { name });
const shortcut = { key: "Enter", ctrlKey: true };

afterEach(() => {
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

it("consumes only share fields, once, without posting or retaining them in history", async () => {
  history.replaceState(null, "", "/?title=note&text=note&url=&keep=1&keep=2#compose");
  const length = history.length;
  const { editor, posts } = compose();
  await waitFor(() => expect(location.search).toBe("?keep=1&keep=2"));
  expect(location.hash).toBe("#compose");
  expect(history.length).toBe(length);
  expect(editor).toHaveValue("note");
  fireEvent.input(editor, { target: { value: "edited" } });
  fireEvent.blur(editor);
  expect(editor).toHaveValue("edited");
  expect(posts).toEqual([]);
});

it("keeps a fork ahead of incoming text during cleanup", async () => {
  history.replaceState({ usr: { content: "fork", format: "python" } }, "", "/?text=ignored");
  const { editor } = compose();
  await waitFor(() => expect(location.search).toBe(""));
  expect(editor).toHaveValue("fork");
  expect(history.state.usr.format).toBe("python");
});

it("requires a separate gesture for the current private draft across all submit paths", async () => {
  const { editor, posts } = compose();
  const draft = '{"copypaste":1,"key":"fixture"}';
  fireEvent.input(editor, { target: { value: draft } });
  fireEvent.keyDown(editor, shortcut);
  expect(screen.getByRole("alert")).not.toHaveTextContent("fixture");
  fireEvent.click(button("Get link"));
  fireEvent.click(button("Edit"));
  expect(editor).toHaveFocus();
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(button("Get link"));
  fireEvent.input(editor, { target: { value: draft + " changed" } });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.keyDown(window, { key: "Enter", metaKey: true });
  expect(posts).toEqual([]);
  fireEvent.click(button("Share anyway"));
  await screen.findByText("Your link is ready");
  expect(posts).toEqual([draft + " changed"]);
});

it("rejects oversized live Unicode and sends the corrected draft only once", async () => {
  const { editor, posts } = compose();
  fireEvent.input(editor, { target: { value: "😀".repeat(262145) } });
  fireEvent.keyDown(editor, shortcut);
  expect(screen.getByRole("alert")).toHaveTextContent("1 MiB");
  fireEvent.input(editor, { target: { value: "corrected" } });
  fireEvent.keyDown(editor, { ...shortcut, isComposing: true });
  fireEvent.keyDown(editor, { ...shortcut, repeat: true });
  await act(async () => {});
  expect(posts).toEqual([]);
  const form = screen.getByRole<HTMLFormElement>("form");
  act(() => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await screen.findByText("Your link is ready");
  expect(posts).toEqual(["corrected"]);
});

it("respects share dismissal, falls back on denial and selects the link if copying fails", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const share = vi
    .fn()
    .mockRejectedValueOnce({ name: "AbortError" })
    .mockRejectedValueOnce({ name: "NotAllowedError" });
  vi.stubGlobal("navigator", { clipboard: { writeText }, share });
  const { editor } = compose();
  fireEvent.input(editor, { target: { value: "hello" } });
  fireEvent.click(button("Get link"));
  await screen.findByText("Link copied");
  writeText.mockClear();
  await act(async () => {
    fireEvent.click(button("Share link"));
  });
  expect(writeText).not.toHaveBeenCalled();
  writeText.mockRejectedValueOnce(new Error("fixture"));
  fireEvent.click(button("Share link"));
  expect(await screen.findByRole("alert")).toHaveTextContent("manually");
  expect(writeText).toHaveBeenCalledWith(location.origin + "/p/sample");
  expect(screen.getByLabelText("Share link", { selector: "input" })).toHaveFocus();
  expect(screen.queryByText("Link copied")).toBeNull();
});

it("stages multiple dropped text files into a multi-file bundle and submits valid bundle JSON", async () => {
  const { posts } = compose();
  const dropZone = document.querySelector(".editor-area")!;
  const fileA = new File(["fn main() {}\n"], "main.rs", { type: "text/plain" });
  const fileB = new File(["# Notes\n"], "README.md", { type: "text/markdown" });

  fireEvent.drop(dropZone, {
    dataTransfer: { files: [fileA, fileB] },
  });

  await screen.findByRole("tab", { name: "main.rs" });
  expect(screen.getByRole("tab", { name: "README.md" })).toBeInTheDocument();

  fireEvent.click(button("Get link"));
  await screen.findByText("Your link is ready");
  expect(posts).toHaveLength(1);
  const parsed = JSON.parse(posts[0]) as {
    mediaType: string;
    files: Array<{ name: string; content: string }>;
  };
  expect(parsed.mediaType).toBe("application/vnd.copypaste.bundle+json");
  expect(parsed.files.map((f) => f.name)).toEqual(["main.rs", "README.md"]);
});
